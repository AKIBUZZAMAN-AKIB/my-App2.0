package dev.nativekit.custom;

import android.annotation.SuppressLint;
import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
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
        /** Interim words of the current utterance only (open+tail), never
         *  including already-committed words — same contract as the phone
         *  recognizer's dictationPartial. Including committed text here made
         *  the composer repeat every committed word. */
        void onPartial(String text);
        /** A committed chunk of final words (may arrive more than once). */
        void onFinal(String text);
        /** Whole-session replacement text (paragraph pass); replaces all
         *  finals so far, must not be appended. */
        void onReplace(String text);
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
    // Audio-time (ms of audio fed to engine) of last speech-energy chunk,
    // and total audio fed. Phantom guard uses audio time, not wall clock,
    // so inference lag on a slow phone cannot drop real finals.
    private volatile long fedAudioMs = 0;
    private volatile long lastSpeechAudioMs = 0;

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
        // Flag only: capture loop exits within one 100 ms read, drains
        // the recorder tail, and inference finishes queued audio.
        // Stopping the recorder here would clip the last word.
        stopRequested.set(true);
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
        int threads = Math.max(1, Math.min(2, Runtime.getRuntime().availableProcessors()));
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
        boolean ended = false;
        // Capture runs on its own urgent thread into a 4 s queue, starting
        // before the model loads: inference blocking must never drop mic
        // audio (that spliced phonemes and hallucinated words), and words
        // spoken during first model load are kept, not clipped.
        ArrayBlockingQueue<float[]> queue = new ArrayBlockingQueue<>(40);
        ArrayBlockingQueue<Boolean> speechChunks = new ArrayBlockingQueue<>(40);
        AtomicBoolean captureDone = new AtomicBoolean(false);
        Thread capture = new Thread(() -> captureLoop(queue, speechChunks, captureDone), "tinyasr-capture");
        try {
            if (!TinyAsrEngine.available()) {
                listener.onError("ENGINE_UNAVAILABLE", "TinyASR engine is not in this build");
                return;
            }
            capture.start();
            long models = loadModels(packs, packId);
            String[] err = new String[1];
            session = TinyAsrEngine.nativeSessionNew(models, language, err);
            if (session == 0) {
                listener.onError("ENGINE_ERROR", err[0] != null ? err[0] : "TinyASR session failed");
                return;
            }
            listener.onStart();
            while (true) {
                float[] chunk = queue.poll(100, TimeUnit.MILLISECONDS);
                if (chunk == null) {
                    if (captureDone.get() && queue.isEmpty()) break;
                    if (abortRequested.get()) break;
                    continue;
                }
                if (abortRequested.get()) break;
                Boolean speech = speechChunks.poll();
                fedAudioMs += chunk.length * 1000L / 16000;
                if (Boolean.TRUE.equals(speech)) lastSpeechAudioMs = fedAudioMs;
                String events = TinyAsrEngine.nativeSessionPush(session, chunk, chunk.length);
                applyEvents(events, false);
            }
            if (!abortRequested.get()) {
                String events = TinyAsrEngine.nativeSessionFinish(session);
                applyEvents(events, true);
            }
        } catch (Exception e) {
            if (!abortRequested.get()) {
                listener.onError("ENGINE_ERROR", e.getMessage() != null ? e.getMessage() : "TinyASR failed");
            }
        } finally {
            stopRecorder();
            try { capture.join(1000); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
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
     * Mic capture only: 16 kHz mono PCM16 at unity gain (host tests:
     * engine accuracy is level-invariant; boosting noise hallucinates).
     */
    private void captureLoop(ArrayBlockingQueue<float[]> queue, ArrayBlockingQueue<Boolean> speechChunks, AtomicBoolean captureDone) {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO);
        try {
            int minBuffer = AudioRecord.getMinBufferSize(16000,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuffer <= 0) {
                listener.onError("AUDIO_ERROR", "Microphone is not available");
                return;
            }
            AudioRecord record = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,
                16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                Math.max(minBuffer, 64000)); // >= 2 s of PCM16 headroom
            recorder = record;
            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                listener.onError("AUDIO_ERROR", "Microphone could not be opened");
                return;
            }
            record.startRecording();
            short[] pcm16 = new short[1600]; // 100 ms
            while (!stopRequested.get()) {
                int read = record.read(pcm16, 0, pcm16.length);
                if (read <= 0) {
                    if (stopRequested.get()) break;
                    if (read == AudioRecord.ERROR_INVALID_OPERATION || read == AudioRecord.ERROR_BAD_VALUE) {
                        listener.onError("AUDIO_ERROR", "Microphone read failed");
                        break;
                    }
                    continue;
                }
                double sumSq = 0;
                for (int i = 0; i < read; i++) {
                    double v = pcm16[i] / 32768.0;
                    sumSq += v * v;
                }
                double rms = Math.sqrt(sumSq / read);
                boolean speech = rms > 0.008;
                // No gain: host measurement showed the engine is level-
                // invariant, and boosting only lifts room noise into
                // hallucinated words during pauses.
                float[] pcm = new float[read];
                for (int i = 0; i < read; i++) pcm[i] = pcm16[i] / 32768f;
                if (queue.remainingCapacity() == 0) {
                    queue.poll(); speechChunks.poll(); // >4 s behind: drop oldest
                }
                queue.offer(pcm);
                speechChunks.offer(speech);
            }
            // Drain whatever the recorder still holds so the last word
            // is not clipped when the user taps stop.
            if (!abortRequested.get()) {
                short[] tail = new short[1600];
                int read;
                while ((read = record.read(tail, 0, tail.length,
                        AudioRecord.READ_NON_BLOCKING)) > 0) {
                    float[] pcm = new float[read];
                    for (int i = 0; i < read; i++) pcm[i] = tail[i] / 32768f;
                    if (!queue.offer(pcm)) break;
                    speechChunks.offer(Boolean.FALSE);
                }
            }
        } catch (Exception e) {
            if (!abortRequested.get()) {
                listener.onError("AUDIO_ERROR", e.getMessage() != null ? e.getMessage() : "Microphone failed");
            }
        } finally {
            captureDone.set(true);
        }
    }

    /**
     * Engine events: commit (final words), partial (open+tail replacing the
     * previous partial), replace (whole text), eou (ignored here). Words
     * join with a space unless "join": true.
     */
    private void applyEvents(String json, boolean finishing) {
        if (json == null || json.equals("[]")) return;
        try {
            JSONArray events = new JSONArray(json);
            String partial = null;
            for (int i = 0; i < events.length(); i++) {
                JSONObject event = events.getJSONObject(i);
                String type = event.optString("type");
                if (type.equals("commit")) {
                    String words = joinWords(event.optJSONArray("words"));
                    // Silence hallucination guard: host tests show >=2 s of
                    // silence/noise makes the engine commit a phantom word.
                    // A commit arriving long after the last speech energy,
                    // with no speech since, is that phantom — drop it.
                    boolean phantom = fedAudioMs - lastSpeechAudioMs > 2500;
                    if (!words.isEmpty() && !phantom) listener.onFinal(words);
                    partial = null;
                } else if (type.equals("replace")) {
                    String words = joinWords(event.optJSONArray("words"));
                    if (!words.isEmpty()) listener.onReplace(words);
                    partial = null;
                } else if (type.equals("partial")) {
                    String open = joinWords(event.optJSONArray("open"));
                    String tail = joinWords(event.optJSONArray("tail"));
                    partial = (open + (open.isEmpty() || tail.isEmpty() ? "" : " ") + tail).trim();
                }
            }
            if (partial != null && !partial.isEmpty() && !finishing) {
                listener.onPartial(partial);
            }
        } catch (Exception ignored) {
            // A malformed event batch must not kill the session or the mic.
        }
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
