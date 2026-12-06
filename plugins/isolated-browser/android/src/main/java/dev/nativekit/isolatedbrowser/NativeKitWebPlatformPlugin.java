package dev.nativekit.isolatedbrowser;

import android.content.Context;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Host-process backing for mini-app web-platform APIs (see WEB_API_TODO.md). Host JS calls
 * these methods only after the mini app's broker call passed the native policy gate
 * (MiniAppPolicyGate, own-origin check) and the host's trusted prompt; nothing here is
 * reachable from a slot process. Each feature keeps its state in its own helper class and
 * releases it when host JS calls release for the session.
 */
@CapacitorPlugin(name = "NativeKitWebPlatform")
public class NativeKitWebPlatformPlugin extends Plugin {

    /** Rejects a call with a stable code host JS maps to a DOMException name. */
    static void fail(PluginCall call, String code, String message) {
        call.reject(message == null ? code : message, code);
    }

    Context context() { return getContext(); }

    void emit(String event, JSObject data) { notifyListeners(event, data); }

    @PluginMethod
    public void info(PluginCall call) {
        JSObject out = new JSObject();
        out.put("platform", "android");
        out.put("apiLevel", android.os.Build.VERSION.SDK_INT);
        call.resolve(out);
    }

    /** Releases every native resource the session holds (host JS calls this when the session ends). */
    @PluginMethod
    public void releaseSession(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        releaseAll(sessionId == null ? "" : sessionId);
        call.resolve();
    }

    /** Item 1: navigator.share({ files }). */
    @PluginMethod
    public void shareFiles(PluginCall call) { WebShareFiles.share(getContext(), call); }

    /** Every native event of a web API request: { channel, id, type, data } (host JS routes by id). */
    private final WebSpeech.Emitter emitter = (channel, id, type, data) -> {
        JSObject event = new JSObject();
        event.put("channel", channel);
        event.put("id", id);
        event.put("type", type);
        event.put("data", data == null ? new JSObject() : data);
        notifyListeners("webPlatformEvent", event);
    };

    /** Item 2: navigator.connection details @capacitor/network does not report. */
    @PluginMethod
    public void networkInfo(PluginCall call) { WebNetworkStorage.networkInfo(getContext(), call); }

    /** Item 3: navigator.storage.persist() / persisted() flag per app. */
    @PluginMethod
    public void storagePersist(PluginCall call) { WebNetworkStorage.storagePersist(getContext(), call); }

    /** Item 4: File System Access on the Storage Access Framework. */
    @PluginMethod public void fsPick(PluginCall call) { WebFileSystem.pick(getContext(), call); }
    @PluginMethod public void fsRead(PluginCall call) { WebFileSystem.read(getContext(), call); }
    @PluginMethod public void fsWriteBegin(PluginCall call) { WebFileSystem.writeBegin(getContext(), call); }
    @PluginMethod public void fsWriteChunk(PluginCall call) { WebFileSystem.writeChunk(call); }
    @PluginMethod public void fsWriteTruncate(PluginCall call) { WebFileSystem.writeTruncate(call); }
    @PluginMethod public void fsWriteCommit(PluginCall call) { WebFileSystem.writeCommit(getContext(), call); }
    @PluginMethod public void fsWriteAbort(PluginCall call) { WebFileSystem.writeAbort(call); }
    @PluginMethod public void fsList(PluginCall call) { WebFileSystem.list(getContext(), call); }
    @PluginMethod public void fsGetEntry(PluginCall call) { WebFileSystem.getEntry(getContext(), call); }
    @PluginMethod public void fsRemoveEntry(PluginCall call) { WebFileSystem.removeEntry(getContext(), call); }
    @PluginMethod public void fsRelease(PluginCall call) { WebFileSystem.release(getContext(), call); }

    /** Item 6: SpeechRecognition on android.speech.SpeechRecognizer. */
    @PluginMethod public void speechRecognitionStart(PluginCall call) { WebSpeech.recognitionStart(getContext(), call, emitter); }
    @PluginMethod public void speechRecognitionStop(PluginCall call) { WebSpeech.recognitionStop(call); }
    @PluginMethod public void speechRecognitionAbort(PluginCall call) { WebSpeech.recognitionAbort(call, emitter); }

    /** Item 7: speechSynthesis on android.speech.tts.TextToSpeech. */
    @PluginMethod public void ttsVoices(PluginCall call) { WebSpeech.voices(getContext(), call, emitter); }
    @PluginMethod public void ttsSpeak(PluginCall call) { WebSpeech.speak(getContext(), call, emitter); }
    @PluginMethod public void ttsStop(PluginCall call) { WebSpeech.stop(call); }
    @PluginMethod public void ttsPause(PluginCall call) { WebSpeech.pause(call, emitter); }
    @PluginMethod public void ttsResume(PluginCall call) { WebSpeech.resume(call, emitter); }

    /** Item 9: navigator.mediaSession mirrored to a framework MediaSession + MediaStyle notification. */
    @PluginMethod public void mediaSessionStart(PluginCall call) { WebMediaSession.start(getContext(), call, emitter); }
    @PluginMethod public void mediaSessionUpdate(PluginCall call) { WebMediaSession.update(getContext(), call); }
    @PluginMethod public void mediaSessionStop(PluginCall call) { WebMediaSession.stop(getContext(), call); }

    /** Item 11: navigator.clipboard.read / readText fallback. */
    @PluginMethod public void clipboardRead(PluginCall call) { WebPickers.clipboardRead(getContext(), call); }

    /** Item 12: navigator.contacts.select (ACTION_PICK, picked contact only). */
    @PluginMethod public void contactsSelect(PluginCall call) { WebPickers.contactsSelect(getContext(), call); }

    /** Item 14: BarcodeDetector (ML Kit, bundled model). */
    @PluginMethod public void barcodeFormats(PluginCall call) { WebBarcode.formats(call); }
    @PluginMethod public void barcodeDetect(PluginCall call) { WebBarcode.detect(call); }

    void releaseAll(String sessionId) {
        WebSpeech.release(sessionId, emitter);
        WebMediaSession.release(getContext(), sessionId);
        if (sessionId == null) WebFileSystem.abortAll();
    }

    @Override protected void handleOnDestroy() {
        releaseAll(null);
        super.handleOnDestroy();
    }
}
