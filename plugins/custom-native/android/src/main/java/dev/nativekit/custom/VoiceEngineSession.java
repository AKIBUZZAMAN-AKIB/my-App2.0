package dev.nativekit.custom;

import android.annotation.SuppressLint;
import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * One offline TinyASR recognition session: AudioRecord (16 kHz mono) feeds
 * the engine on a worker thread; commit/partial events become interim and
 * final text. Exactly one session runs at a time (mic and mini-apps share
 * the engine); a second start fails BUSY so the caller can fall back to the
 * phone recognizer. The microphone is released on every exit path —
 * stop, abort, error, or engine failure.
 */
final class VoiceEngineSession {
    interface Listener {
        void onStart();
        /** Interim text: committed words plus the current partial. */
        void onPartial(String text);
        /** A committed chunk of final words (may arrive more than once). */
        void onFinal(String text);
        void onError(String code, String message);
        void onEnd();
    }

    private static final AtomicBoolean BUSY = new AtomicBoolean(false);
    private static long loadedModels;
    private static String loadedPackId;
    private static boolean unloadAfterSession;

    private final Context context;
    private final VoicePackManager packs;
    private final String packId;
    private final String language;
    private final Listener listener;
    private final AtomicBoolean stopRequested = new AtomicBoolean(false);
    private final AtomicBoolean abortRequested = new AtomicBoolean(false);
    private volatile AudioRecord recorder;
    private volatile Thread worker;

    VoiceEngineSession(Context context, VoicePackManager packs, String packId, String language, Listener listener) {
        this.context = context.getApplicationContext();
        this.packs = packs;
        this.packId = packId;
        this.language = language;
        this.listener = listener;
    }

    /** False when another session is running (caller falls back to system voice). */
    boolean start() {
        if (!BUSY.compareAndSet(false, true)) return false;
        worker = new Thread(this::run, "tinyasr-session");
        worker.start();
        return true;
    }

    /** Finish: deliver the final words, then end. */
    void stop() {
        stopRequested.set(true);
        stopRecorder();
    }

    /** Discard: release the mic now, deliver nothing more. */
    void abort() {
        abortRequested.set(true);
        stopRequested.set(true);
        stopRecorder();
    }

    private void stopRecorder() {
        AudioRecord r = recorder;
        if (r != null) {
            try { r.stop(); } catch (Exception ignored) { /* already stopped */ }
        }
    }

    /** Free the cached model when its pack is deleted (after any live session). */
    static synchronized void unloadIfLoaded(String packId) {
        if (packId.equals(loadedPackId)) {
            if (BUSY.get()) {
                unloadAfterSession = true;
            } else {
                TinyAsrEngine.nativeFree(loadedModels);
                loadedModels = 0;
                loadedPackId = null;
            }
        }
    }

    private static synchronized long loadModels(VoicePackManager packs, String packId) throws Exception {
        if (loadedModels != 0 && packId.equals(loadedPackId)) return loadedModels;
        String[] paths = packs.ensureUnpacked(packId);
        String[] err = new String[1];
        long models = TinyAsrEngine.nativeLoad(paths[0], paths[1], err);
        if (models == 0) throw new Exception(err[0] != null ? err[0] : "TinyASR model load failed");
        int threads = Math.max(1, Math.min(4, Runtime.getRuntime().availableProcessors()));
        TinyAsrEngine.nativeSetThreads(models, threads);
        if (loadedModels != 0) TinyAsrEngine.nativeFree(loadedModels);
        loadedModels = models;
        loadedPackId = packId;
        unloadAfterSession = false;
        return models;
    }

    @SuppressLint("MissingPermission") // RECORD_AUDIO is checked by the plugin before start
    private void run() {
        long session = 0;
        StringBuilder committed = new StringBuilder();
        boolean ended = false;
        try {
            if (!TinyAsrEngine.available()) {
                listener.onError("ENGINE_UNAVAILABLE", "TinyASR engine is not in this build");
                return;
            }
            long models = loadModels(packs, packId);
            String[] err = new String[1];
            session = TinyAsrEngine.nativeSessionNew(models, language, err);
            if (session == 0) {
                listener.onError("ENGINE_ERROR", err[0] != null ? err[0] : "TinyASR session failed");
                return;
            }
            int minBuffer = AudioRecord.getMinBufferSize(16000,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuffer <= 0) {
                listener.onError("AUDIO_ERROR", "Microphone is not available");
                return;
            }
            AudioRecord record = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,
                16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                Math.max(minBuffer, 16000));
            recorder = record;
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                listener.onError("AUDIO_ERROR", "Microphone could not be opened");
                return;
            }
            record.startRecording();
            listener.onStart();
            short[] pcm16 = new short[1600]; // 100 ms
            float[] pcm = new float[1600];
            while (!stopRequested.get()) {
                int read = record.read(pcm16, 0, pcm16.length);
                if (read <= 0) {
                    if (stopRequested.get()) break;
                    if (read == AudioRecord.ERROR_INVALID_OPERATION || read == AudioRecord.ERROR_BAD_VALUE) {
                        listener.onError("AUDIO_ERROR", "Microphone read failed");
                        return;
                    }
                    continue;
                }
                for (int i = 0; i < read; i++) pcm[i] = pcm16[i] / 32768f;
                String events = TinyAsrEngine.nativeSessionPush(session, pcm, read);
                applyEvents(events, committed, false);
            }
            if (!abortRequested.get()) {
                String events = TinyAsrEngine.nativeSessionFinish(session);
                applyEvents(events, committed, true);
            }
        } catch (Exception e) {
            if (!abortRequested.get()) {
                listener.onError("ENGINE_ERROR", e.getMessage() != null ? e.getMessage() : "TinyASR failed");
            }
        } finally {
            AudioRecord r = recorder;
            recorder = null;
            if (r != null) {
                try { r.stop(); } catch (Exception ignored) { /* already stopped */ }
                r.release();
            }
            if (session != 0) TinyAsrEngine.nativeSessionFree(session);
            synchronized (VoiceEngineSession.class) {
                if (unloadAfterSession && loadedModels != 0) {
                    TinyAsrEngine.nativeFree(loadedModels);
                    loadedModels = 0;
                    loadedPackId = null;
                    unloadAfterSession = false;
                }
            }
            BUSY.set(false);
            if (!ended) listener.onEnd();
        }
    }

    /**
     * Engine events: commit (final words), partial (open+tail replacing the
     * previous partial), replace (whole text), eou (ignored here). Words
     * join with a space unless "join": true.
     */
    private void applyEvents(String json, StringBuilder committed, boolean finishing) {
        if (json == null || json.equals("[]")) return;
        try {
            JSONArray events = new JSONArray(json);
            String partial = null;
            for (int i = 0; i < events.length(); i++) {
                JSONObject event = events.getJSONObject(i);
                String type = event.optString("type");
                if (type.equals("commit")) {
                    String words = joinWords(event.optJSONArray("words"));
                    if (!words.isEmpty()) {
                        appendWords(committed, words);
                        listener.onFinal(words);
                    }
                    partial = "";
                } else if (type.equals("replace")) {
                    String words = joinWords(event.optJSONArray("words"));
                    committed.setLength(0);
                    committed.append(words);
                    if (!words.isEmpty()) listener.onFinal(words);
                    partial = "";
                } else if (type.equals("partial")) {
                    String open = joinWords(event.optJSONArray("open"));
                    String tail = joinWords(event.optJSONArray("tail"));
                    partial = (open + (open.isEmpty() || tail.isEmpty() ? "" : " ") + tail).trim();
                }
            }
            if (partial != null && !finishing) {
                String text = (committed + (committed.length() == 0 || partial.isEmpty() ? "" : " ") + partial).trim();
                if (!text.isEmpty()) listener.onPartial(text);
            }
        } catch (Exception ignored) {
            // A malformed event batch must not kill the session or the mic.
        }
    }

    private static void appendWords(StringBuilder into, String words) {
        if (into.length() > 0 && !words.startsWith(" ")) into.append(' ');
        into.append(words);
    }

    private static String joinWords(JSONArray words) {
        if (words == null) return "";
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < words.length(); i++) {
            JSONObject word = words.optJSONObject(i);
            if (word == null) continue;
            String text = word.optString("text");
            if (text.isEmpty()) continue;
            if (out.length() > 0 && !word.optBoolean("join", false)) out.append(' ');
            out.append(text);
        }
        return out.toString();
    }
}
