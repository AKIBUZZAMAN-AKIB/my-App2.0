package dev.nativekit.isolatedbrowser;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;

import androidx.webkit.WebViewFeature;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

import org.json.JSONObject;

@CapacitorPlugin(name = "NativeKitIsolatedBrowser")
public final class NativeKitIsolatedBrowserPlugin extends Plugin implements IsolatedBrowserBrokerService.Listener, TrustedUiRegistry.PanelBridge, MiniAppResourceWatchdog.Listener {
    private static final long PANEL_REQUEST_TIMEOUT_MS = 15_000L;

    private volatile String activeSessionId;
    private volatile String activeRemoteSessionId;
    private volatile String activeAppId;
    private volatile String activeTitle;
    /** Control-panel requests from the host-process panel, awaiting the host bridge (panelResponse). */
    private final Map<String, PendingPanel> pendingPanel = new ConcurrentHashMap<>();
    private final Handler main = new Handler(Looper.getMainLooper());

    private static final class PendingPanel {
        final String sessionId;
        final MiniAppControlPanel.Callback callback;
        PendingPanel(String sessionId, MiniAppControlPanel.Callback callback) {
            this.sessionId = sessionId;
            this.callback = callback;
        }
    }

    @Override public void load() {
        IsolatedBrowserBrokerService.setListener(this);
        TrustedUiRegistry.setPanelBridge(this);
        // Pre-warm the isolated process (RAM permitting) so the first mini-app
        // launch skips the Chromium provider cold init.
        IsolatedBrowserWarmupService.warm(getContext());
    }

    @PluginMethod
    public void runtimeInfo(PluginCall call) {
        JSObject result = new JSObject();
        result.put("supported", Build.VERSION.SDK_INT >= 28);
        result.put("platform", "android");
        result.put("apiLevel", Build.VERSION.SDK_INT);
        result.put("persistentPartitions", true);
        result.put("profilePartitions", WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE));
        result.put("completeSiteDataDeletion", WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA));
        call.resolve(result);
    }

    @PluginMethod
    public void isStaged(PluginCall call) {
        try {
            String appId = required(call, "appId");
            String integrity = required(call, "integrity");
            JSObject result = new JSObject();
            result.put("staged", IsolatedAppStore.isStaged(getContext(), appId, integrity));
            call.resolve(result);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void beginStage(PluginCall call) {
        try {
            String stageId = IsolatedAppStore.begin(
                getContext(),
                required(call, "appId"),
                required(call, "integrity"),
                required(call, "entry"),
                requiredInt(call, "fileCount"),
                requiredLong(call, "totalBytes")
            );
            JSObject result = new JSObject();
            result.put("stageId", stageId);
            call.resolve(result);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void writeStageChunk(PluginCall call) {
        try {
            long bytesWritten = IsolatedAppStore.writeChunk(
                getContext(),
                required(call, "stageId"),
                required(call, "path"),
                requiredLong(call, "offset"),
                call.getString("data", ""),
                Boolean.TRUE.equals(call.getBoolean("final", false))
            );
            JSObject result = new JSObject();
            result.put("bytesWritten", bytesWritten);
            call.resolve(result);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void commitStage(PluginCall call) {
        try {
            String host = IsolatedAppStore.commit(getContext(), required(call, "stageId"));
            JSObject result = new JSObject();
            result.put("origin", "https://" + host);
            call.resolve(result);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void abortStage(PluginCall call) {
        try {
            IsolatedAppStore.abort(getContext(), required(call, "stageId"));
            call.resolve();
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void removeStagedApp(PluginCall call) {
        try {
            String appId = required(call, "appId");
            IsolatedAppStore.removeApp(getContext(), appId);
            deleteSiteData(call, appId);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    /**
     * Deletes the isolated WebView profile / site data (cookies, localStorage,
     * IndexedDB, cache) for one app while keeping its staged package. Used by the
     * mini-app control panel's "Clear app data" after the session has closed.
     */
    @PluginMethod
    public void clearSiteData(PluginCall call) {
        try {
            String appId = required(call, "appId");
            if (activeSessionId != null) throw new IllegalStateException("Close the isolated app before clearing its site data");
            deleteSiteData(call, appId);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    /**
     * Deletes the app's WebView data in its own slot process, then any copy left in the
     * shared :nativekit_isolated directory by builds before per-app processes.
     */
    private void deleteSiteData(PluginCall call, String appId) {
        if (Build.VERSION.SDK_INT < 28) {
            call.resolve();
            return;
        }
        int slot = MiniAppProcessSlots.slotFor(appId);
        runCleanup(MiniAppProcessSlots.cleanupServiceClass(slot), appId, slotError -> {
            if (slotError != null) { call.reject(slotError); return; }
            runCleanup(IsolatedStorageCleanupService.class, appId, legacyError -> {
                if (legacyError != null) call.reject(legacyError);
                else call.resolve();
            });
        });
    }

    private interface CleanupDone { void done(String error); }

    private void runCleanup(Class<? extends IsolatedStorageCleanupService> service, String appId, CleanupDone done) {
        AtomicBoolean completed = new AtomicBoolean(false);
        Handler handler = new Handler(Looper.getMainLooper());
        Runnable timeout = () -> {
            if (completed.compareAndSet(false, true)) done.done("Timed out while deleting isolated browser data");
        };
        ResultReceiver receiver = new ResultReceiver(handler) {
            @Override protected void onReceiveResult(int resultCode, Bundle resultData) {
                if (!completed.compareAndSet(false, true)) return;
                handler.removeCallbacks(timeout);
                if (resultCode == IsolatedStorageCleanupService.RESULT_OK) done.done(null);
                else done.done(resultData == null ? "Could not delete isolated browser data" : resultData.getString("error", "Could not delete isolated browser data"));
            }
        };
        Intent cleanup = new Intent(getContext(), service);
        cleanup.putExtra(IsolatedStorageCleanupService.EXTRA_APP_ID, appId);
        cleanup.putExtra(IsolatedStorageCleanupService.EXTRA_RESULT, receiver);
        getContext().startService(cleanup);
        handler.postDelayed(timeout, 20_000L);
    }

    /**
     * Host bridge reply to an isolatedBrowserPanelRequest event. Those events come only
     * from the trusted panel in this (host) process; the reply goes back in-process.
     */
    @PluginMethod
    public void panelResponse(PluginCall call) {
        try {
            String sessionId = required(call, "sessionId");
            String requestId = required(call, "requestId");
            String result = call.getString("result", "");
            String error = call.getString("error", "");
            PendingPanel pending = pendingPanel.get(requestId);
            if (pending == null || !pending.sessionId.equals(sessionId) || !pendingPanel.remove(requestId, pending)) throw new IllegalStateException("Isolated control panel request is not pending");
            if (error != null && !error.isEmpty()) pending.callback.done(null, error);
            else {
                JSONObject parsed;
                try { parsed = new JSONObject(result == null || result.isEmpty() ? "{}" : result); }
                catch (Exception invalid) { pending.callback.done(null, "The host returned an invalid response"); call.resolve(); return; }
                pending.callback.done(parsed, null);
            }
            call.resolve();
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void open(PluginCall call) {
        if (Build.VERSION.SDK_INT < 28) {
            call.reject("Isolated Android WebView requires API 28 or newer");
            return;
        }
        try {
            String sessionId = required(call, "sessionId");
            String token = required(call, "token");
            String appId = required(call, "appId");
            String integrity = required(call, "integrity");
            String entry = required(call, "entry");
            if (!IsolatedAppStore.isStaged(getContext(), appId, integrity)) throw new IllegalStateException("App package is not staged");
            if (activeRemoteSessionId != null || (activeSessionId != null && !activeSessionId.equals(sessionId))) throw new IllegalStateException("Another isolated browser session is already open");
            if (sessionId.equals(activeSessionId) && activeAppId != null && !activeAppId.equals(appId)) throw new IllegalStateException("Session is bound to another app");
            String rendererToken = UUID.randomUUID().toString();
            // Per-app process: the host picks the slot from the app id and makes sure the
            // slot's process holds no other app before launching (kills and reaps it).
            int slot = MiniAppProcessSlots.slotFor(appId);
            if (!MiniAppProcessSlots.prepare(getContext(), slot, appId)) throw new IllegalStateException("The mini-app process slot could not be recycled; try again");
            // The broker binds a private channel to (session, app id, slot). Only this
            // launch intent carries it, so the app id is never self-asserted by the app.
            android.os.Messenger channel = IsolatedBrowserBrokerService.registerSession(sessionId, appId, token, rendererToken, slot);
            activeSessionId = sessionId;
            activeAppId = appId;
            activeTitle = required(call, "title");

            Intent intent = new Intent(getContext(), MiniAppProcessSlots.activityClass(slot));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_CHANNEL, channel);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_SLOT, slot);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_SESSION_ID, sessionId);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_TOKEN, token);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_RENDERER_TOKEN, rendererToken);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_APP_ID, appId);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_TITLE, required(call, "title"));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_INTEGRITY, integrity);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_ENTRY, entry);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_BOOTSTRAP, required(call, "bootstrap"));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_ALLOWED_HOSTS, stringArray(call.getArray("allowedHosts")));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_ALLOW_DIRECT_NETWORK, Boolean.TRUE.equals(call.getBoolean("allowDirectNetwork", false)));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_NETWORK_MODE, call.getString("networkMode", ""));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_COLOR_SCHEME, call.getString("colorScheme", "dark"));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_MEDIA_AUTOPLAY, Boolean.TRUE.equals(call.getBoolean("mediaAutoplay", false)));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_HANG_DELAY, requiredLong(call, "hangTerminationDelayMs"));
            intent.putExtra(PageAgentHost.EXTRA_ENABLED, !Boolean.FALSE.equals(call.getBoolean("pageAgent", Boolean.TRUE)));
            intent.putExtra(PageAgentHost.EXTRA_LANGUAGE, call.getString("pageAgentLanguage", "en-US"));
            getContext().startActivity(intent);
            // Host-side memory/CPU budgets for the slot processes (app.config.json
            // appBrowser.isolated.resourceWatchdog). Sampling runs only while needed.
            MiniAppResourceWatchdog.start(getContext(), this, watchdogBudgets(call.getObject("resourceWatchdog")));
            // Kill-protect the host process while the mini app is in front —
            // without this, low-RAM devices cold-restart the agent app on close.
            IsolatedSessionKeepAliveService.start(getContext());
            JSObject result = new JSObject();
            result.put("origin", "https://" + IsolatedAppStore.originHost(appId));
            call.resolve(result);
        } catch (Exception error) {
            String sessionId = call.getString("sessionId", "");
            if (!sessionId.isEmpty()) IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
            if (sessionId.equals(activeSessionId)) clearActiveSession();
            call.reject(message(error), error);
        }
    }

    private void clearActiveSession() {
        String sessionId = activeSessionId;
        activeSessionId = null;
        activeAppId = null;
        activeTitle = null;
        if (sessionId != null) endTrustedUi(sessionId, "The isolated app session was closed");
    }

    /** Closes any host consent UI / panel for the session and fails its pending panel requests. */
    private void endTrustedUi(String sessionId, String reason) {
        TrustedUiRegistry.cancelSession(sessionId, reason);
        for (Map.Entry<String, PendingPanel> entry : pendingPanel.entrySet()) {
            PendingPanel pending = entry.getValue();
            if (pending.sessionId.equals(sessionId) && pendingPanel.remove(entry.getKey(), pending)) pending.callback.done(null, reason);
        }
    }

    /**
     * Shows the per-call permission prompt in the HOST process (MiniAppTrustedUiActivity),
     * like the system permission controller. The mini-app process is not involved: it
     * can neither draw this prompt nor answer it. The tap comes back in-process.
     */
    @PluginMethod
    public void requestPermission(PluginCall call) {
        try {
            String sessionId = required(call, "sessionId");
            if (!sessionId.equals(activeSessionId)) throw new IllegalStateException("The isolated app session is not active");
            String requestId = required(call, "requestId");
            String appName = required(call, "appName");
            String capability = required(call, "capability");
            String method = required(call, "method");
            String argumentSummary = call.getString("argumentSummary", "");
            long timeoutMs = requiredLong(call, "timeoutMs");
            String appId = activeAppId;
            if (appId == null || !IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) throw new IllegalStateException("The isolated app session is not active");
            if (TrustedUiRegistry.nonceForRequest(sessionId, requestId) != null) throw new IllegalStateException("Duplicate permission request");
            TrustedUiRegistry.Ticket ticket = TrustedUiRegistry.issueConsent(sessionId, appId, appName, capability, method, argumentSummary, timeoutMs, (action, reason) -> {
                if (action == null) call.reject(reason == null || reason.isEmpty() ? "The permission prompt was dismissed" : reason);
                else {
                    JSObject result = new JSObject();
                    result.put("shown", true);
                    result.put("action", action);
                    call.resolve(result);
                }
            });
            TrustedUiRegistry.indexRequest(sessionId, requestId, ticket.nonce);
            if (!launchTrustedUi(ticket.nonce)) TrustedUiRegistry.cancel(ticket.nonce, "Trusted permission UI is unavailable for this isolated session");
        } catch (Exception error) { call.reject(message(error), error); }
    }

    private boolean launchTrustedUi(String nonce) {
        try {
            getContext().startActivity(MiniAppTrustedUiActivity.intent(getContext(), nonce));
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    @PluginMethod
    public void dismissPermission(PluginCall call) {
        try {
            String sessionId = required(call, "sessionId");
            String requestId = required(call, "requestId");
            String nonce = TrustedUiRegistry.nonceForRequest(sessionId, requestId);
            if (nonce != null) TrustedUiRegistry.cancel(nonce, "The permission prompt was dismissed by the host");
            call.resolve();
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        if (Build.VERSION.SDK_INT < 28) { call.reject("Browser-only isolated Android WebView requires API 28 or newer"); return; }
        try {
            if (activeSessionId != null || activeRemoteSessionId != null) throw new IllegalStateException("Another isolated browser session is already open");
            String sessionId = required(call, "sessionId");
            String url = required(call, "url");
            android.net.Uri parsed = android.net.Uri.parse(url);
            if (!"https".equalsIgnoreCase(parsed.getScheme()) || parsed.getHost() == null || parsed.getUserInfo() != null) throw new IllegalArgumentException("Remote URL mode accepts HTTPS URLs without embedded credentials only");
            String title = call.getString("title", parsed.getHost());
            String[] allowedHosts = stringArray(call.getArray("allowedHosts"));
            ResultReceiver receiver = new ResultReceiver(new Handler(Looper.getMainLooper())) {
                @Override protected void onReceiveResult(int resultCode, Bundle data) {
                    String state = data == null ? "unknown" : data.getString("state", "unknown");
                    JSObject event = new JSObject();
                    event.put("sessionId", sessionId);
                    event.put("state", state);
                    event.put("reason", data == null ? "" : data.getString("reason", ""));
                    notifyListeners("remoteBrowserStatus", event, true);
                    if (("closed".equals(state) || "failed".equals(state)) && sessionId.equals(activeRemoteSessionId)) {
                        activeRemoteSessionId = null;
                        endSessionHousekeeping();
                    }
                }
            };
            Intent intent = new Intent(getContext(), RemoteBrowserActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            intent.putExtra(RemoteBrowserActivity.EXTRA_SESSION_ID, sessionId);
            intent.putExtra(RemoteBrowserActivity.EXTRA_URL, url);
            intent.putExtra(RemoteBrowserActivity.EXTRA_TITLE, title);
            intent.putExtra(RemoteBrowserActivity.EXTRA_ALLOWED_HOSTS, allowedHosts);
            intent.putExtra(RemoteBrowserActivity.EXTRA_RESULT, receiver);
            intent.putExtra(PageAgentHost.EXTRA_ENABLED, !Boolean.FALSE.equals(call.getBoolean("pageAgent", Boolean.TRUE)));
            intent.putExtra(PageAgentHost.EXTRA_LANGUAGE, call.getString("pageAgentLanguage", "en-US"));
            String searchEngine = call.getString("searchEngine", null);
            if (BrowserLogic.isEngine(searchEngine)) intent.putExtra(RemoteBrowserActivity.EXTRA_SEARCH_ENGINE, searchEngine);
            Boolean searchSuggestions = call.getBoolean("searchSuggestions", null);
            if (searchSuggestions != null) intent.putExtra(RemoteBrowserActivity.EXTRA_SEARCH_SUGGESTIONS, searchSuggestions ? "on" : "off");
            String browserPrefs = call.getString("browserPrefs", null);
            if (browserPrefs != null && browserPrefs.length() <= 4096) intent.putExtra(RemoteBrowserActivity.EXTRA_BROWSER_PREFS, browserPrefs);
            activeRemoteSessionId = sessionId;
            getContext().startActivity(intent);
            IsolatedSessionKeepAliveService.start(getContext());
            JSObject result = new JSObject(); result.put("sessionId", sessionId); call.resolve(result);
        } catch (Exception error) { activeRemoteSessionId = null; call.reject(message(error), error); }
    }

    @PluginMethod
    public void closeUrl(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        if (!sessionId.isEmpty() && sessionId.equals(activeRemoteSessionId)) {
            Intent intent = new Intent(getContext(), RemoteBrowserActivity.class);
            intent.setAction(RemoteBrowserActivity.ACTION_CLOSE);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            intent.putExtra(RemoteBrowserActivity.EXTRA_SESSION_ID, sessionId);
            getContext().startActivity(intent);
            activeRemoteSessionId = null;
            endSessionHousekeeping();
        }
        call.resolve();
    }

    @PluginMethod
    public void executeScript(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT < 28) { call.reject("Requires API 28+"); return; }
        String sessionId = required(call, "sessionId");
        String script = required(call, "script");
        if (sessionId.isEmpty() || script.isEmpty()) { call.reject("sessionId and script required"); return; }
        String evalId = java.util.UUID.randomUUID().toString();
        call.setKeepAlive(true);
        boolean queued = IsolatedBrowserBrokerService.requestEval(sessionId, evalId, script, (result, error) -> {
            if (error != null) {
                call.reject(error);
            } else {
                com.getcapacitor.JSObject ret = new com.getcapacitor.JSObject();
                ret.put("result", result);
                ret.put("evalId", evalId);
                call.resolve(ret);
            }
        });
        if (!queued) {
            call.reject("Failed to queue eval - session not found or transport unavailable");
        }
    }

    @PluginMethod
    public void getSnapshot(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT < 28) { call.reject("Requires API 28+"); return; }
        String sessionId = required(call, "sessionId");
        String mode = call.getString("mode", "atlas");
        String script;
        if ("atlas".equals(mode)) {
            script = "(function(){ try { const els = Array.from(document.querySelectorAll('a,button,input,form')).slice(0,100).map(e=>{ const r=e.getBoundingClientRect(); return {tag:e.tagName.toLowerCase(), text:(e.innerText||e.value||'').slice(0,200), href:e.href||'', id:e.id||'', className:e.className||'', x:Math.round(r.x), y:Math.round(r.y), w:Math.round(r.width), h:Math.round(r.height)}; }); return JSON.stringify({url:location.href, title:document.title, snapshot:els}); } catch(e){ return JSON.stringify({error:String(e)}); } })()";
        } else {
            script = "(function(){ try { return JSON.stringify({url:location.href, title:document.title, html:document.documentElement.outerHTML.slice(0,200000)}); } catch(e){ return JSON.stringify({error:String(e)}); } })()";
        }
        String evalId = java.util.UUID.randomUUID().toString();
        call.setKeepAlive(true);
        boolean queued = IsolatedBrowserBrokerService.requestEval(sessionId, evalId, script, (result, error) -> {
            if (error != null) {
                call.reject(error);
            } else {
                com.getcapacitor.JSObject ret = new com.getcapacitor.JSObject();
                ret.put("snapshot", result);
                ret.put("mode", mode);
                call.resolve(ret);
            }
        });
        if (!queued) call.reject("Failed to queue snapshot - session not found");
    }

    @PluginMethod
    public void postMessage(PluginCall call) {
        try {
            String sessionId = required(call, "sessionId");
            String message = required(call, "message");
            if (!IsolatedBrowserBrokerService.deliver(sessionId, message)) throw new IllegalStateException("Isolated renderer response channel is unavailable");
            call.resolve();
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void close(PluginCall call) {
        String sessionId = call.getString("sessionId", "");
        if (!sessionId.isEmpty()) IsolatedBrowserBrokerService.unregisterSession(sessionId, true);
        if (!sessionId.isEmpty()) endTrustedUi(sessionId, "The isolated app session was closed");
        if (sessionId.equals(activeSessionId)) clearActiveSession();
        endSessionHousekeeping();
        call.resolve();
    }

    @Override public void onRequest(String sessionId, String appId, String token, String origin, String request) {
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", appId);
        event.put("token", token);
        event.put("origin", origin);
        event.put("request", request);
        notifyListeners("isolatedBrowserRequest", event, true);
    }

    /** The slot's info button asked for the panel. appId comes from the broker's host record. */
    @Override public void onPanelOpen(String sessionId, String appId) {
        if (!sessionId.equals(activeSessionId) || !appId.equals(activeAppId)) return;
        String title = activeTitle == null ? "Mini app" : activeTitle;
        TrustedUiRegistry.Ticket ticket = TrustedUiRegistry.issuePanel(sessionId, appId, title);
        if (ticket != null && !launchTrustedUi(ticket.nonce)) TrustedUiRegistry.cancel(ticket.nonce, "unavailable");
    }

    /**
     * TrustedUiRegistry.PanelBridge: a panel action from the HOST-process panel. Forwarded
     * to the host bridge as the existing isolatedBrowserPanelRequest event; the session
     * and app id come from the ticket the host issued, never from a mini app.
     */
    @Override public void request(String sessionId, String appId, String action, String payloadJson, MiniAppControlPanel.Callback callback) {
        if (!sessionId.equals(activeSessionId) || !appId.equals(activeAppId) || !IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) {
            callback.done(null, "The app session is not available");
            return;
        }
        String requestId = UUID.randomUUID().toString();
        PendingPanel pending = new PendingPanel(sessionId, callback);
        pendingPanel.put(requestId, pending);
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", appId);
        event.put("requestId", requestId);
        event.put("action", action);
        event.put("payload", payloadJson);
        event.put("source", "host");
        notifyListeners("isolatedBrowserPanelRequest", event, false);
        main.postDelayed(() -> {
            if (pendingPanel.remove(requestId, pending)) pending.callback.done(null, "The host app did not respond. Try again.");
        }, PANEL_REQUEST_TIMEOUT_MS);
    }

    /** TrustedUiRegistry.PanelBridge: the trusted panel's Close button. */
    @Override public void closeApp(String sessionId) {
        if (!sessionId.equals(activeSessionId)) return;
        if (!IsolatedBrowserBrokerService.requestClientClose(sessionId)) {
            IsolatedBrowserBrokerService.unregisterSession(sessionId, true);
            JSObject event = new JSObject();
            event.put("sessionId", sessionId);
            event.put("appId", activeAppId == null ? "" : activeAppId);
            event.put("state", "closed");
            event.put("reason", "closed from the app panel");
            notifyListeners("isolatedBrowserStatus", event, true);
            clearActiveSession();
            endSessionHousekeeping();
        }
    }

    @Override public void onStatus(String sessionId, String appId, String state, String reason) {
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", appId);
        event.put("state", state);
        event.put("reason", reason);
        if (IsolatedBrowserBrokerService.STATUS_POLICY_VIOLATION.equals(state)) {
            // A slot process tried to grant/revoke for itself. Fail closed: end the
            // session, close host consent UI and kill that slot's process.
            int slot = IsolatedBrowserBrokerService.slotOf(sessionId);
            IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
            endTrustedUi(sessionId, "The mini app was stopped for a policy violation");
            if (slot >= 0) MiniAppProcessSlots.kill(getContext(), slot);
            event.put("state", "processGone");
            event.put("reason", "policy violation: " + reason);
            notifyListeners("isolatedBrowserStatus", event, true);
            if (sessionId.equals(activeSessionId)) clearActiveSession();
            endSessionHousekeeping();
            return;
        }
        notifyListeners("isolatedBrowserStatus", event, true);
        if ("processGone".equals(state)) {
            // Crash recovery: the slot's process is gone; no consent UI may outlive it.
            endTrustedUi(sessionId, "The mini-app process exited");
            MiniAppProcessSlots.forget(IsolatedBrowserBrokerService.slotOf(sessionId), appId);
            MiniAppResourceWatchdog.resetSlot(IsolatedBrowserBrokerService.slotOf(sessionId));
        }
        if ("closed".equals(state)) {
            IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
            if (sessionId.equals(activeSessionId)) clearActiveSession();
            endSessionHousekeeping();
        }
    }

    // Session over: release the kill-protection and (RAM permitting) pre-warm the
    // isolated process again so the NEXT open is warm too.
    private void endSessionHousekeeping() {
        IsolatedSessionKeepAliveService.stop(getContext());
        IsolatedBrowserWarmupService.warm(getContext());
    }

    /** MiniAppResourceWatchdog.Listener: first warning of an over-budget streak. */
    @Override public void onSlotResourceWarning(int slot, String owner, String reason) {
        String sessionId = IsolatedBrowserBrokerService.sessionInSlot(slot);
        if (sessionId == null) return;
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", IsolatedBrowserBrokerService.appIdOf(sessionId));
        event.put("state", "resourceWarning");
        event.put("reason", reason);
        notifyListeners("isolatedBrowserStatus", event, true);
    }

    /**
     * MiniAppResourceWatchdog.Listener: the slot stayed over budget. Same fail-closed
     * cleanup as a policy violation: end the session, close its host consent UI and
     * panel, kill the slot process and report processGone so the JS bridge cleans up.
     */
    @Override public void onSlotOverBudget(int slot, String owner, String reason) {
        String sessionId = IsolatedBrowserBrokerService.sessionInSlot(slot);
        if (sessionId == null) {
            // A leftover process with no session (e.g. kept alive after close): just reclaim it.
            MiniAppProcessSlots.kill(getContext(), slot);
            MiniAppResourceWatchdog.resetSlot(slot);
            return;
        }
        String appId = IsolatedBrowserBrokerService.appIdOf(sessionId);
        IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
        endTrustedUi(sessionId, "The mini app was stopped for using too much memory or CPU");
        MiniAppProcessSlots.kill(getContext(), slot);
        MiniAppResourceWatchdog.resetSlot(slot);
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", appId);
        event.put("state", "processGone");
        event.put("reason", "resource budget exceeded: " + reason);
        notifyListeners("isolatedBrowserStatus", event, true);
        if (sessionId.equals(activeSessionId)) clearActiveSession();
        endSessionHousekeeping();
    }

    @Override public boolean hasActiveSession() {
        return activeSessionId != null || activeRemoteSessionId != null;
    }

    private static MiniAppResourcePolicy.Budgets watchdogBudgets(JSObject config) {
        MiniAppResourcePolicy.Budgets budgets = new MiniAppResourcePolicy.Budgets();
        if (config == null) return budgets.normalized();
        budgets.enabled = config.optBoolean("enabled", budgets.enabled);
        budgets.sampleIntervalMs = config.optLong("sampleIntervalMs", budgets.sampleIntervalMs);
        budgets.foregroundMemoryBudgetMb = config.optInt("foregroundMemoryBudgetMb", budgets.foregroundMemoryBudgetMb);
        budgets.backgroundMemoryBudgetMb = config.optInt("backgroundMemoryBudgetMb", budgets.backgroundMemoryBudgetMb);
        budgets.foregroundCpuBudgetPercent = config.optInt("foregroundCpuBudgetPercent", budgets.foregroundCpuBudgetPercent);
        budgets.backgroundCpuBudgetPercent = config.optInt("backgroundCpuBudgetPercent", budgets.backgroundCpuBudgetPercent);
        budgets.warnAfterSamples = config.optInt("warnAfterSamples", budgets.warnAfterSamples);
        budgets.killAfterSamples = config.optInt("killAfterSamples", budgets.killAfterSamples);
        return budgets.normalized();
    }

    @Override protected void handleOnDestroy() {
        MiniAppResourceWatchdog.stop();
        IsolatedBrowserBrokerService.setListener(null);
        TrustedUiRegistry.setPanelBridge(null);
        super.handleOnDestroy();
    }

    private static String required(PluginCall call, String key) {
        String value = call.getString(key);
        if (value == null || value.isEmpty()) throw new IllegalArgumentException("Missing " + key);
        return value;
    }

    private static int requiredInt(PluginCall call, String key) {
        Integer value = call.getInt(key);
        if (value == null) throw new IllegalArgumentException("Missing " + key);
        return value;
    }

    private static long requiredLong(PluginCall call, String key) {
        Object value = call.getData().opt(key);
        if (!(value instanceof Number)) throw new IllegalArgumentException("Missing " + key);
        return ((Number) value).longValue();
    }

    private static String[] stringArray(JSArray input) throws Exception {
        if (input == null) return new String[0];
        List<String> result = new ArrayList<>();
        for (int index = 0; index < input.length(); index++) result.add(input.getString(index));
        return result.toArray(new String[0]);
    }

    private static String message(Exception error) {
        return error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
    }
}
