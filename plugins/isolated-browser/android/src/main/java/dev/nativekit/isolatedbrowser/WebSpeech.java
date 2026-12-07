package dev.nativekit.isolatedbrowser;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Items 6 and 7 (HOST process): SpeechRecognition on android.speech.SpeechRecognizer and
 * speechSynthesis on android.speech.tts.TextToSpeech. Every event goes to host JS as the
 * plugin event `webPlatformEvent` { channel, id, type, data } with the spec's event names
 * and error codes; host JS routes it to the one subscription that owns the id.
 */
final class WebSpeech {
    private static final Handler main = new Handler(Looper.getMainLooper());

    interface Emitter { void emit(String channel, String id, String type, JSObject data); }

    private WebSpeech() {}

    // ==== SpeechRecognition ===============================================================

    private static final class Recognition {
        final String id; final String sessionId; final Intent intent; final boolean continuous;
        SpeechRecognizer recognizer; boolean stopping; boolean ended; boolean sawSpeech; boolean audioStarted;
        Recognition(String id, String sessionId, Intent intent, boolean continuous) { this.id = id; this.sessionId = sessionId; this.intent = intent; this.continuous = continuous; }
    }

    private static final Map<String, Recognition> recognitions = new ConcurrentHashMap<>();

    /** SpeechRecognizer.ERROR_* -> SpeechRecognitionErrorCode (null: no error event, nomatch instead). */
    static String recognitionError(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_NO_MATCH: return null;
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "no-speech";
            case SpeechRecognizer.ERROR_AUDIO: return "audio-capture";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
            case SpeechRecognizer.ERROR_SERVER: return "network";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "not-allowed";
            case 12: // ERROR_LANGUAGE_NOT_SUPPORTED (API 31)
            case 13: // ERROR_LANGUAGE_UNAVAILABLE (API 31)
                return "language-not-supported";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "service-not-allowed";
            default: return "aborted";
        }
    }

    static void recognitionStart(Context context, PluginCall call, Emitter emitter) {
        String id = call.getString("id", "");
        if (id == null || id.isEmpty() || recognitions.containsKey(id)) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "recognition has already started"); return; }
        if (!SpeechRecognizer.isRecognitionAvailable(context)) { NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "No speech recognizer on this device"); return; }
        String lang = call.getString("lang", "");
        boolean continuous = Boolean.TRUE.equals(call.getBoolean("continuous", false));
        boolean interim = Boolean.TRUE.equals(call.getBoolean("interimResults", false));
        int maxAlternatives = Math.max(1, Math.min(10, call.getInt("maxAlternatives", 1)));
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, interim);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, maxAlternatives);
        intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.getPackageName());
        if (lang != null && !lang.isEmpty()) intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
        Recognition recognition = new Recognition(id, call.getString("sessionId", ""), intent, continuous);
        recognitions.put(id, recognition);
        call.resolve();
        MiniAppRuntimePermissionActivity.request(context, Collections.singletonList(Manifest.permission.RECORD_AUDIO), (Set<String> granted) -> {
            if (recognition.ended || recognition.stopping) { finish(recognition, emitter, null); return; }
            if (!granted.contains(Manifest.permission.RECORD_AUDIO)) { finish(recognition, emitter, "not-allowed"); return; }
            main.post(() -> listen(context, recognition, emitter));
        });
    }

    private static void listen(Context context, Recognition recognition, Emitter emitter) {
        if (recognition.ended) return;
        try {
            if (recognition.recognizer == null) {
                recognition.recognizer = SpeechRecognizer.createSpeechRecognizer(context);
                recognition.recognizer.setRecognitionListener(listener(context, recognition, emitter));
                emitter.emit("speechRecognition", recognition.id, "start", new JSObject());
            }
            recognition.recognizer.startListening(recognition.intent);
        } catch (Exception error) {
            finish(recognition, emitter, "service-not-allowed");
        }
    }

    private static RecognitionListener listener(Context context, Recognition r, Emitter emitter) {
        return new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {
                if (!r.audioStarted) { r.audioStarted = true; emitter.emit("speechRecognition", r.id, "audiostart", new JSObject()); }
            }
            @Override public void onBeginningOfSpeech() {
                if (!r.sawSpeech) {
                    r.sawSpeech = true;
                    emitter.emit("speechRecognition", r.id, "soundstart", new JSObject());
                    emitter.emit("speechRecognition", r.id, "speechstart", new JSObject());
                }
            }
            @Override public void onRmsChanged(float rmsdB) {}
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override public void onEndOfSpeech() {
                if (r.continuous && !r.stopping) return; // the session goes on; speechend comes at the end
                endSpeech(r, emitter);
            }
            @Override public void onError(int error) {
                String code = recognitionError(error);
                // Continuous: silence between phrases is not the end of the session.
                if (r.continuous && !r.stopping && (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)) { listen(context, r, emitter); return; }
                if (code == null) { emitter.emit("speechRecognition", r.id, "nomatch", new JSObject()); finish(r, emitter, null); return; }
                finish(r, emitter, r.stopping && "aborted".equals(code) ? null : code);
            }
            @Override public void onResults(Bundle results) {
                emitResult(r, emitter, results, true);
                if (r.continuous && !r.stopping) { listen(context, r, emitter); return; }
                finish(r, emitter, null);
            }
            @Override public void onPartialResults(Bundle partial) { emitResult(r, emitter, partial, false); }
            @Override public void onEvent(int eventType, Bundle params) {}
        };
    }

    private static void emitResult(Recognition r, Emitter emitter, Bundle bundle, boolean isFinal) {
        ArrayList<String> texts = bundle == null ? null : bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (texts == null || texts.isEmpty()) {
            if (isFinal) emitter.emit("speechRecognition", r.id, "nomatch", new JSObject());
            return;
        }
        float[] scores = bundle.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES);
        JSArray alternatives = new JSArray();
        for (int i = 0; i < texts.size(); i++) {
            JSObject alternative = new JSObject();
            alternative.put("transcript", texts.get(i));
            // CONFIDENCE_SCORES is optional; -1 there means "not available" -> 0 (spec range 0..1).
            alternative.put("confidence", scores != null && i < scores.length && scores[i] >= 0 ? scores[i] : 0);
            alternatives.put(alternative);
        }
        JSObject data = new JSObject();
        data.put("alternatives", alternatives);
        data.put("final", isFinal);
        emitter.emit("speechRecognition", r.id, "result", data);
    }

    private static void endSpeech(Recognition r, Emitter emitter) {
        if (r.sawSpeech) {
            r.sawSpeech = false;
            emitter.emit("speechRecognition", r.id, "speechend", new JSObject());
            emitter.emit("speechRecognition", r.id, "soundend", new JSObject());
        }
        if (r.audioStarted) { r.audioStarted = false; emitter.emit("speechRecognition", r.id, "audioend", new JSObject()); }
    }

    private static void finish(Recognition r, Emitter emitter, String error) {
        main.post(() -> {
            if (r.ended) return;
            r.ended = true;
            recognitions.remove(r.id);
            if (r.recognizer != null) { try { r.recognizer.destroy(); } catch (Exception ignored) { /* gone */ } r.recognizer = null; }
            endSpeech(r, emitter);
            if (error != null) {
                JSObject data = new JSObject();
                data.put("error", error);
                data.put("message", "");
                emitter.emit("speechRecognition", r.id, "error", data);
            }
            emitter.emit("speechRecognition", r.id, "end", new JSObject());
        });
    }

    /** stop(): keep what was heard (a final result follows), then end. */
    static void recognitionStop(PluginCall call) {
        Recognition r = recognitions.get(call.getString("id", ""));
        call.resolve();
        if (r == null) return;
        main.post(() -> {
            r.stopping = true;
            if (r.recognizer != null) { try { r.recognizer.stopListening(); } catch (Exception ignored) { /* gone */ } }
        });
    }

    /** abort(): drop everything, no result; the spec fires error `aborted` then end. */
    static void recognitionAbort(PluginCall call, Emitter emitter) {
        Recognition r = recognitions.get(call.getString("id", ""));
        call.resolve();
        if (r == null) return;
        main.post(() -> {
            r.stopping = true;
            if (r.recognizer != null) { try { r.recognizer.cancel(); } catch (Exception ignored) { /* gone */ } }
            finish(r, emitter, "aborted");
        });
    }

    // ==== speechSynthesis =================================================================

    private static final class Utterance {
        final String id; final String sessionId; String text; int offset; int lastBoundary; boolean paused; boolean ended; long startedAt;
        String lang; String voiceURI; float rate; float pitch; float volume;
        Utterance(String id, String sessionId) { this.id = id; this.sessionId = sessionId == null ? "" : sessionId; }
    }

    /** The one utterance the engine speaks now (TextToSpeech is one shared engine for every mini app). */
    private static volatile String speakingId;

    /**
     * Another app's (or the same app's) utterance that the engine is about to drop with
     * QUEUE_FLUSH ends with error `interrupted`, so its page does not wait for an `end` forever.
     */
    private static void interruptOthers(String exceptId, Emitter emitter) {
        for (Utterance other : new ArrayList<>(utterances.values())) {
            if (other.id.equals(exceptId) || other.ended) continue;
            other.ended = true;
            utterances.remove(other.id);
            JSObject data = eventData(other, other.lastBoundary, 0, "");
            data.put("error", "interrupted");
            emitter.emit("speechSynthesis", other.id, "error", data);
        }
    }

    private static TextToSpeech tts;
    private static int ttsStatus = Integer.MIN_VALUE; // MIN_VALUE: initializing
    private static final List<Runnable> waiting = new ArrayList<>();
    private static final Map<String, Utterance> utterances = new ConcurrentHashMap<>();

    private static void withTts(Context context, Emitter emitter, Runnable ready, Runnable failed) {
        main.post(() -> {
            if (tts != null && ttsStatus == TextToSpeech.SUCCESS) { ready.run(); return; }
            if (tts != null && ttsStatus != Integer.MIN_VALUE) { failed.run(); return; }
            waiting.add(() -> { if (ttsStatus == TextToSpeech.SUCCESS) ready.run(); else failed.run(); });
            if (tts != null) return;
            tts = new TextToSpeech(context.getApplicationContext(), (status) -> main.post(() -> {
                ttsStatus = status;
                if (status == TextToSpeech.SUCCESS) tts.setOnUtteranceProgressListener(progress(emitter));
                List<Runnable> run = new ArrayList<>(waiting);
                waiting.clear();
                for (Runnable r : run) r.run();
            }));
        });
    }

    private static UtteranceProgressListener progress(Emitter emitter) {
        return new UtteranceProgressListener() {
            @Override public void onStart(String id) {
                Utterance u = utterances.get(id);
                if (u == null || u.offset > 0) return; // a resume is not a new start
                u.startedAt = SystemClock.elapsedRealtime();
                emitter.emit("speechSynthesis", id, "start", eventData(u, 0, 0, ""));
            }
            @Override public void onDone(String id) {
                Utterance u = utterances.get(id);
                if (u == null || u.paused || u.ended) return;
                u.ended = true;
                utterances.remove(id);
                emitter.emit("speechSynthesis", id, "end", eventData(u, u.offset + u.text.length(), 0, ""));
            }
            @Override public void onError(String id) { onError(id, TextToSpeech.ERROR); }
            @Override public void onError(String id, int errorCode) {
                Utterance u = utterances.get(id);
                if (u == null || u.ended) return;
                u.ended = true;
                utterances.remove(id);
                JSObject data = eventData(u, u.lastBoundary, 0, "");
                data.put("error", errorCode == TextToSpeech.ERROR_NETWORK || errorCode == TextToSpeech.ERROR_NETWORK_TIMEOUT ? "network"
                    : errorCode == TextToSpeech.ERROR_NOT_INSTALLED_YET ? "voice-unavailable"
                    : errorCode == TextToSpeech.ERROR_SERVICE ? "synthesis-unavailable"
                    : errorCode == TextToSpeech.ERROR_OUTPUT ? "audio-hardware" : "synthesis-failed");
                emitter.emit("speechSynthesis", id, "error", data);
            }
            @Override public void onStop(String id, boolean interrupted) { /* cancel is reported by the page; pause by ttsPause */ }
            @Override public void onRangeStart(String id, int start, int end, int frame) {
                Utterance u = utterances.get(id);
                if (u == null || u.paused) return;
                u.lastBoundary = u.offset + start;
                emitter.emit("speechSynthesis", id, "boundary", eventData(u, u.offset + start, end - start, "word"));
            }
        };
    }

    private static JSObject eventData(Utterance u, int charIndex, int charLength, String name) {
        JSObject data = new JSObject();
        data.put("charIndex", charIndex);
        data.put("charLength", charLength);
        data.put("elapsedTime", u.startedAt == 0 ? 0 : SystemClock.elapsedRealtime() - u.startedAt);
        data.put("name", name);
        return data;
    }

    static void voices(Context context, PluginCall call, Emitter emitter) {
        withTts(context, emitter, () -> {
            JSArray list = new JSArray();
            Voice defaultVoice = null;
            try { defaultVoice = tts.getDefaultVoice(); } catch (Exception ignored) { /* none */ }
            Set<Voice> all = null;
            try { all = tts.getVoices(); } catch (Exception ignored) { /* engine without voice list */ }
            if (all != null) for (Voice voice : all) {
                if (voice.getFeatures() != null && voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
                JSObject item = new JSObject();
                item.put("voiceURI", voice.getName());
                item.put("name", voice.getName());
                item.put("lang", voice.getLocale().toLanguageTag());
                item.put("localService", !voice.isNetworkConnectionRequired());
                item.put("default", voice.equals(defaultVoice));
                list.put(item);
            }
            JSObject out = new JSObject();
            out.put("voices", list);
            call.resolve(out);
        }, () -> NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "No text-to-speech engine on this device"));
    }

    static void speak(Context context, PluginCall call, Emitter emitter) {
        String id = call.getString("id", "");
        if (id == null || id.isEmpty() || utterances.containsKey(id)) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "Utterance is already speaking"); return; }
        Utterance u = new Utterance(id, call.getString("sessionId", ""));
        u.text = call.getString("text", "");
        u.lang = call.getString("lang", "");
        u.voiceURI = call.getString("voiceURI", "");
        u.rate = call.getFloat("rate", 1f);
        u.pitch = Math.max(0.1f, call.getFloat("pitch", 1f)); // Android rejects 0
        u.volume = call.getFloat("volume", 1f);
        withTts(context, emitter, () -> {
            if (u.voiceURI != null && !u.voiceURI.isEmpty()) {
                Voice match = null;
                try { for (Voice voice : tts.getVoices()) if (voice.getName().equals(u.voiceURI)) { match = voice; break; } } catch (Exception ignored) { /* no list */ }
                if (match == null || tts.setVoice(match) != TextToSpeech.SUCCESS) { NativeKitWebPlatformPlugin.fail(call, "VOICE", "The voice is not available"); return; }
            } else if (u.lang != null && !u.lang.isEmpty()) {
                int result = tts.setLanguage(Locale.forLanguageTag(u.lang));
                if (result == TextToSpeech.LANG_MISSING_DATA || result == TextToSpeech.LANG_NOT_SUPPORTED) { NativeKitWebPlatformPlugin.fail(call, "LANGUAGE", "The language is not available"); return; }
            } else {
                try { Voice voice = tts.getDefaultVoice(); if (voice != null) tts.setVoice(voice); } catch (Exception ignored) { /* engine default */ }
            }
            interruptOthers(id, emitter);
            utterances.put(id, u);
            if (!say(u)) { utterances.remove(id); NativeKitWebPlatformPlugin.fail(call, "OPERATION", "The text could not be spoken"); return; }
            call.resolve();
        }, () -> NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "No text-to-speech engine on this device"));
    }

    private static boolean say(Utterance u) {
        tts.setSpeechRate(u.rate);
        tts.setPitch(u.pitch);
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, u.volume);
        String rest = u.text.substring(Math.min(u.text.length(), u.offset));
        speakingId = u.id;
        return tts.speak(rest, TextToSpeech.QUEUE_FLUSH, params, u.id) == TextToSpeech.SUCCESS;
    }

    static void stop(PluginCall call) {
        Utterance u = utterances.remove(call.getString("id", ""));
        call.resolve();
        if (u == null) return;
        u.ended = true;
        // Only the utterance the engine is speaking may stop it: one app's cancel() never
        // silences another app's speech.
        main.post(() -> { if (tts != null && u.id.equals(speakingId)) { tts.stop(); speakingId = null; } });
    }

    /** Android TTS cannot pause: stop, and remember the last word boundary for resume. */
    static void pause(PluginCall call, Emitter emitter) {
        Utterance u = utterances.get(call.getString("id", ""));
        call.resolve();
        if (u == null || u.paused) return;
        main.post(() -> {
            u.paused = true;
            if (tts != null && u.id.equals(speakingId)) { tts.stop(); speakingId = null; }
            emitter.emit("speechSynthesis", u.id, "pause", eventData(u, u.lastBoundary, 0, ""));
        });
    }

    static void resume(PluginCall call, Emitter emitter) {
        Utterance u = utterances.get(call.getString("id", ""));
        call.resolve();
        if (u == null || !u.paused) return;
        main.post(() -> {
            u.paused = false;
            u.offset = u.lastBoundary;
            interruptOthers(u.id, emitter);
            emitter.emit("speechSynthesis", u.id, "resume", eventData(u, u.offset, 0, ""));
            if (tts == null || !say(u)) {
                utterances.remove(u.id);
                u.ended = true;
                JSObject data = eventData(u, u.offset, 0, "");
                data.put("error", "synthesis-failed");
                emitter.emit("speechSynthesis", u.id, "error", data);
            }
        });
    }

    // ==== teardown ========================================================================

    /** Ends what a session (or, with null, everything) still runs. */
    static void release(String sessionId, Emitter emitter) {
        for (Recognition r : new ArrayList<>(recognitions.values())) {
            if (sessionId != null && !sessionId.equals(r.sessionId)) continue;
            r.stopping = true;
            finish(r, emitter, "aborted");
        }
        if (sessionId != null) {
            boolean stopEngine = false;
            for (Utterance u : new ArrayList<>(utterances.values())) {
                if (!sessionId.equals(u.sessionId)) continue;
                u.ended = true;
                utterances.remove(u.id);
                if (u.id.equals(speakingId)) stopEngine = true;
            }
            if (stopEngine) main.post(() -> { if (tts != null) { tts.stop(); speakingId = null; } });
        }
        if (sessionId == null) {
            utterances.clear();
            main.post(() -> { if (tts != null) { tts.stop(); tts.shutdown(); tts = null; ttsStatus = Integer.MIN_VALUE; } });
        }
    }
}
