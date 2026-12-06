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

    void releaseAll(String sessionId) {
    }

    @Override protected void handleOnDestroy() {
        releaseAll(null);
        super.handleOnDestroy();
    }
}
