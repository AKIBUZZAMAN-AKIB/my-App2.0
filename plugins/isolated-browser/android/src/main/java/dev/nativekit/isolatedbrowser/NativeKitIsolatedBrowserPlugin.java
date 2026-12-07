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

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "NativeKitIsolatedBrowser")
public final class NativeKitIsolatedBrowserPlugin extends Plugin implements IsolatedBrowserBrokerService.Listener, TrustedUiRegistry.PanelBridge, MiniAppResourceWatchdog.Listener {
    private static final long PANEL_REQUEST_TIMEOUT_MS = 15_000L;

    /**
     * Open mini-app sessions, one per app id and at most one per process slot. Several
     * can be open at once (one on screen, the rest in the background) so that apps can
     * message each other; opening one never closes another while a slot is free.
     */
    private static final class MiniSession {
        final String sessionId;
        final String appId;
        final String title;
        final int slot;
        /** Launch-time network mode; a mode change stops the session, so it never goes stale. */
        final String networkMode;
        MiniSession(String sessionId, String appId, String title, int slot, String networkMode) {
            this.sessionId = sessionId;
            this.appId = appId;
            this.title = title;
            this.slot = slot;
            this.networkMode = networkMode == null || networkMode.isEmpty() ? "full" : networkMode;
        }
    }
    private final java.util.concurrent.ConcurrentHashMap<String, MiniSession> miniSessions = new java.util.concurrent.ConcurrentHashMap<>();
    /** Serializes slot assignment so two opens never race for the same slot. */
    private final Object openLock = new Object();
    private volatile String activeRemoteSessionId;
    /** Control-panel requests from the host-process panel, awaiting the host bridge (panelResponse). */
    private final Map<String, PendingPanel> pendingPanel = new ConcurrentHashMap<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** Native policy gate: one trusted prompt at a time per session; the rest wait here (main thread only). */
    private final Map<String, ArrayDeque<Runnable>> promptQueues = new HashMap<>();
    private final Set<String> promptBusy = new HashSet<>();
    private static final long NATIVE_PROMPT_TIMEOUT_MS = 90_000L;
    private static final int MAX_QUEUED_PROMPTS = 16;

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
        // Per-app WebView data directories: deleting an app's data removes the whole
        // directory, which is complete on every WebView version.
        result.put("completeSiteDataDeletion", true);
        // Mini apps that can be open at once, one per process slot.
        result.put("maxConcurrentSessions", MiniAppProcessSlots.SLOT_COUNT);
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
            MiniAppPolicyStore.remove(getContext(), appId);
            deleteSiteData(call, appId);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    /**
     * Deletes the isolated WebView profile / site data (cookies, localStorage,
     * IndexedDB, cache) for one app while keeping its staged package. Used by the
     * mini-app control panel's "Clear app data" after the session has closed.
     */
    /**
     * The real storage of one app, the same numbers the settings page and
     * navigator.storage.estimate() show: bundle, WebView data and WebView + proxy cache.
     */
    @PluginMethod
    public void appStorageUsage(PluginCall call) {
        final String appId;
        try { appId = required(call, "appId"); } catch (Exception error) { call.reject(message(error), error); return; }
        new Thread(() -> {
            try {
                long[] web = MiniAppDataDirectories.usage(MiniAppProcessSlots.dataDir(getContext()), getContext().getCacheDir(), appId);
                long proxyCache = MiniAppDataDirectories.treeSize(new java.io.File(getContext().getCacheDir(), "proxy-http/" + MiniAppDataDirectories.suffixFor(appId)));
                long bundle = MiniAppDataDirectories.treeSize(new java.io.File(new java.io.File(IsolatedAppStore.root(getContext()), "apps"), IsolatedAppStore.appKey(appId)));
                JSObject result = new JSObject();
                result.put("bundle", bundle);
                result.put("data", web[0]);
                result.put("cache", web[1] + proxyCache);
                call.resolve(result);
            } catch (Exception error) { call.reject(message(error), error); }
        }, "miniapp-storage-usage").start();
    }

    /** "Clear cache" on the app's info page: the WebView HTTP cache and the proxy cache only. */
    @PluginMethod
    public void clearAppCache(PluginCall call) {
        final String appId;
        try {
            appId = required(call, "appId");
            if (sessionForApp(appId) != null) throw new IllegalStateException("Close the isolated app before clearing its cache");
        } catch (Exception error) { call.reject(message(error), error); return; }
        new Thread(() -> {
            try {
                MiniAppProcessSlots.deleteAppCache(getContext(), appId);
                call.resolve();
            } catch (Exception error) { call.reject(message(error), error); }
        }, "miniapp-clear-cache").start();
    }

    @PluginMethod
    public void clearSiteData(PluginCall call) {
        try {
            String appId = required(call, "appId");
            if (sessionForApp(appId) != null) throw new IllegalStateException("Close the isolated app before clearing its site data");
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
        new Thread(() -> {
            try {
                // The app's own WebView data directory (any slot it ever ran in): its
                // process is killed and reaped first, then the directories are deleted
                // and confirmed gone, else this rejects (fail closed).
                MiniAppProcessSlots.deleteAppData(getContext(), appId);
                // The host proxy's per-app HTTP cache goes with the rest of the app's data.
                deleteTree(new java.io.File(getContext().getCacheDir(), "proxy-http/" + MiniAppDataDirectories.suffixFor(appId)));
            } catch (Exception error) {
                call.reject(message(error), error);
                return;
            }
            runCleanup(IsolatedStorageCleanupService.class, appId, legacyError -> {
                if (legacyError != null) call.reject(legacyError);
                else call.resolve();
            });
        }, "miniapp-data-delete").start();
    }

    private static void deleteTree(java.io.File file) {
        java.io.File[] children = file.listFiles();
        if (children != null) for (java.io.File child : children) deleteTree(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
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
            String title = required(call, "title");
            if (activeRemoteSessionId != null) throw new IllegalStateException("Another isolated browser session is already open");
            MiniSession existing = miniSessions.get(sessionId);
            if (existing != null && !existing.appId.equals(appId)) throw new IllegalStateException("Session is bound to another app");
            String rendererToken = UUID.randomUUID().toString();
            int slot;
            synchronized (openLock) {
                // One session per app id: a second open of the same app replaces its
                // previous session in the same (warm) process.
                MiniSession sameApp = sessionForApp(appId);
                if (sameApp != null && !sameApp.sessionId.equals(sessionId)) closeMiniSession(sameApp, "closed", "replaced by a new session of the same app");
                // Per-app process: the host picks the slot (its own, else a free one, else
                // the least-recently-used one that is not on screen or protected) and makes
                // sure the slot's process holds no other app (kills and reaps it).
                boolean[] hasSession = new boolean[MiniAppProcessSlots.SLOT_COUNT];
                boolean[] hostProtected = new boolean[MiniAppProcessSlots.SLOT_COUNT];
                java.util.Set<String> protectedIds = new java.util.HashSet<>(java.util.Arrays.asList(stringArray(call.getArray("protectedSessionIds"))));
                for (MiniSession open : miniSessions.values()) {
                    if (open.sessionId.equals(sessionId) || open.slot < 0 || open.slot >= MiniAppProcessSlots.SLOT_COUNT) continue;
                    hasSession[open.slot] = true;
                    if (protectedIds.contains(open.sessionId)) hostProtected[open.slot] = true;
                }
                MiniAppProcessSlots.Lease lease = MiniAppProcessSlots.acquire(getContext(), appId, hasSession, hostProtected);
                if (lease == null) throw new IllegalStateException("All mini-app slots are in use by apps on screen or exchanging messages; close one and try again");
                slot = lease.slot;
                if (lease.evictedSession) {
                    // The least-recently-used background app gave up its slot: its process is
                    // already gone; end its session so the host bridge cleans up.
                    for (MiniSession open : miniSessions.values()) {
                        if (open.slot == slot && !open.sessionId.equals(sessionId)) closeMiniSession(open, "evicted", "closed to free a mini-app slot (least recently used)");
                    }
                }
                // The broker binds a private channel to (session, app id, slot). Only this
                // launch intent carries it, so the app id is never self-asserted by the app.
                miniSessions.put(sessionId, new MiniSession(sessionId, appId, title, slot, call.getString("networkMode", "full")));
            }
            android.os.Messenger channel = IsolatedBrowserBrokerService.registerSession(sessionId, appId, token, rendererToken, slot);

            Intent intent = new Intent(getContext(), MiniAppProcessSlots.activityClass(slot));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_CHANNEL, channel);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_SLOT, slot);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_SESSION_ID, sessionId);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_TOKEN, token);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_RENDERER_TOKEN, rendererToken);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_APP_ID, appId);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_TITLE, title);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_INTEGRITY, integrity);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_ENTRY, entry);
            intent.putExtra(IsolatedBrowserActivity.EXTRA_START_QUERY, IsolatedBrowserActivity.validStartQuery(call.getString("startQuery", "")));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_BOOTSTRAP, required(call, "bootstrap"));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_ALLOWED_HOSTS, stringArray(call.getArray("allowedHosts")));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_BLOCKED_HOSTS, stringArray(call.getArray("blockedHosts")));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_ALLOW_DIRECT_NETWORK, Boolean.TRUE.equals(call.getBoolean("allowDirectNetwork", false)));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_NETWORK_MODE, call.getString("networkMode", ""));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_COLOR_SCHEME, call.getString("colorScheme", "dark"));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_MEDIA_AUTOPLAY, Boolean.TRUE.equals(call.getBoolean("mediaAutoplay", false)));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_PROXY_READ_ACCESS, !Boolean.FALSE.equals(call.getBoolean("proxyReadAccess", true)));
            intent.putExtra(IsolatedBrowserActivity.EXTRA_CROSS_ORIGIN_ISOLATED, Boolean.TRUE.equals(call.getBoolean("crossOriginIsolated", false)));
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
            result.put("slot", slot);
            call.resolve(result);
        } catch (Exception error) {
            String sessionId = call.getString("sessionId", "");
            if (!sessionId.isEmpty()) IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
            clearMiniSession(sessionId);
            call.reject(message(error), error);
        }
    }

    private MiniSession sessionForApp(String appId) {
        if (appId == null) return null;
        for (MiniSession open : miniSessions.values()) if (open.appId.equals(appId)) return open;
        return null;
    }

    private MiniSession activeMiniSession(String sessionId, String appId) {
        MiniSession open = sessionId == null ? null : miniSessions.get(sessionId);
        if (open == null || (appId != null && !open.appId.equals(appId))) return null;
        return open;
    }

    /** Forgets a session record and closes its host consent UI. */
    private void clearMiniSession(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) return;
        if (miniSessions.remove(sessionId) != null) endTrustedUi(sessionId, "The isolated app session was closed");
    }

    /** Ends a session from the host side (replaced or evicted) and tells the host bridge. */
    private void closeMiniSession(MiniSession open, String state, String reason) {
        IsolatedBrowserBrokerService.unregisterSession(open.sessionId, true);
        clearMiniSession(open.sessionId);
        JSObject event = new JSObject();
        event.put("sessionId", open.sessionId);
        event.put("appId", open.appId);
        event.put("state", state);
        event.put("reason", reason);
        notifyListeners("isolatedBrowserStatus", event, true);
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
            MiniSession open = activeMiniSession(sessionId, null);
            if (open == null) throw new IllegalStateException("The isolated app session is not active");
            String requestId = required(call, "requestId");
            String appName = required(call, "appName");
            String capability = required(call, "capability");
            String method = required(call, "method");
            String argumentSummary = call.getString("argumentSummary", "");
            long timeoutMs = requiredLong(call, "timeoutMs");
            String appId = open.appId;
            if (!IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) throw new IllegalStateException("The isolated app session is not active");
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
            if (!miniSessions.isEmpty() || activeRemoteSessionId != null) throw new IllegalStateException("Another isolated browser session is already open");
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

    /**
     * Host JS -> slot window control (wake lock, orientation, PiP, NFC). Host JS calls this
     * only after its own authorize() passed for the session's broker call; the action list
     * is fixed in IsolatedBrowserBrokerService.SLOT_CONTROL_ACTIONS.
     */
    @PluginMethod
    public void slotControl(PluginCall call) {
        String sessionId = required(call, "sessionId");
        String action = required(call, "action");
        com.getcapacitor.JSObject args = call.getObject("args", new com.getcapacitor.JSObject());
        if (sessionId.isEmpty() || action.isEmpty()) { call.reject("sessionId and action required"); return; }
        String controlId = java.util.UUID.randomUUID().toString();
        call.setKeepAlive(true);
        boolean queued = IsolatedBrowserBrokerService.requestSlotControl(sessionId, controlId, action, args == null ? "{}" : args.toString(), (result, error) -> {
            call.setKeepAlive(false);
            if (error != null) {
                call.reject(error, error);
            } else {
                try { call.resolve(new com.getcapacitor.JSObject(result == null || result.isEmpty() ? "{}" : result)); }
                catch (Exception parse) { call.resolve(); }
            }
        });
        if (!queued) { call.setKeepAlive(false); call.reject("The mini app window is not available", "UNAVAILABLE"); }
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
        clearMiniSession(sessionId);
        endSessionHousekeeping();
        call.resolve();
    }

    /**
     * Native policy enforcement point. Every mini-app RPC is classified and decided here,
     * from the native MiniAppPolicyStore, BEFORE host JavaScript sees it: blocked calls are
     * answered natively and never reach JS, "ask" calls go through the native trusted
     * prompt (whose answer is written straight into the native store), and only allowed
     * calls are forwarded to the host bridge, stamped with the native authorization.
     */
    @Override public void onRequest(String sessionId, String appId, String token, String origin, String request) {
        if (Looper.myLooper() == Looper.getMainLooper()) gateRequest(sessionId, appId, token, origin, request);
        else main.post(() -> gateRequest(sessionId, appId, token, origin, request));
    }

    private void gateRequest(String sessionId, String appId, String token, String origin, String request) {
        MiniAppPolicyGate.Classified call = MiniAppPolicyGate.classify(request, appId);
        if (call.kind == MiniAppPolicyGate.Kind.MALFORMED) return; // The host bridge drops malformed envelopes too.
        if (call.kind == MiniAppPolicyGate.Kind.CONTROL) {
            forwardRequest(sessionId, appId, token, origin, request, call, "control");
            return;
        }
        if (call.kind == MiniAppPolicyGate.Kind.UNKNOWN) {
            denyRequest(sessionId, appId, token, call, "POLICY_DENIED", "Native API is not exposed to App Browser: " + call.method);
            return;
        }
        if (!MiniAppPolicyGate.originAllowed(call, origin, expectedAppOrigin(appId))) {
            denyRequest(sessionId, appId, token, call, "SECURITY_ORIGIN", "Web platform APIs are only available to the app's own origin");
            return;
        }
        if (call.kind == MiniAppPolicyGate.Kind.HANDLE) {
            // Follow-up on something granted in this session: no prompt, but a block or a
            // disabled app still stops it natively. Host JS checks the handle is this session's.
            JSONObject record = MiniAppPolicyStore.get(getContext(), appId);
            if (record == null || !record.optBoolean("enabled", false)
                || MiniAppPolicyStore.BLOCK.equals(MiniAppPolicyStore.effectiveIgnoringEnabled(record, call.policyMethod, call.capability))) {
                denyRequest(sessionId, appId, token, call, "POLICY_DENIED", "Native API blocked for " + appId + ": " + call.policyMethod);
                return;
            }
            forwardRequest(sessionId, appId, token, origin, request, call, "handle");
            return;
        }
        MiniSession titled = activeMiniSession(sessionId, appId);
        // Sandboxed means no internet: refuse every network broker call natively too (the
        // host bridge's checkAppUrl refuses them again), so no prompt is ever shown for it.
        if (titled != null && MiniAppPolicyGate.deniedBySandbox(titled.networkMode, call)) {
            denyRequest(sessionId, appId, token, call, "NETWORK_SANDBOXED", "This app is sandboxed (no internet access)");
            return;
        }
        String title = titled != null ? titled.title : appId;
        decideNatively(sessionId, appId, title, call.capability, call.policyMethod, call.summary,
            () -> IsolatedBrowserBrokerService.isRegistered(sessionId, appId),
            new GateResult() {
                @Override public void allowed(String authorization) {
                    if (!IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) return;
                    forwardRequest(sessionId, appId, token, origin, request, call, authorization);
                }
                @Override public void denied(String code, String message) {
                    denyRequest(sessionId, appId, token, call, code, message);
                }
            });
    }

    private static String expectedAppOrigin(String appId) {
        try { return "https://" + IsolatedAppStore.originHost(appId); } catch (Exception error) { return null; }
    }

    private interface GateResult {
        void allowed(String authorization);
        void denied(String code, String message);
    }

    private interface Liveness { boolean alive(); }

    /** The single native decision path for broker calls and iframe-fallback authorizeCall. Main thread. */
    private void decideNatively(String queueKey, String appId, String title, String capability, String policyMethod, String summary, Liveness liveness, GateResult result) {
        JSONObject record = MiniAppPolicyStore.get(getContext(), appId);
        String decision = MiniAppPolicyStore.decide(record, policyMethod, capability);
        if (MiniAppPolicyStore.ALLOW.equals(decision)) { result.allowed("stored_allow"); return; }
        if (MiniAppPolicyStore.BLOCK.equals(decision)) {
            result.denied("POLICY_DENIED", record == null ? "No native policy is registered for " + appId : "Native API blocked for " + appId + ": " + policyMethod);
            return;
        }
        ArrayDeque<Runnable> queue = promptQueues.get(queueKey);
        if (queue == null) { queue = new ArrayDeque<>(); promptQueues.put(queueKey, queue); }
        if (queue.size() >= MAX_QUEUED_PROMPTS) { result.denied("RATE_LIMITED", "Too many permission requests are waiting"); return; }
        queue.add(() -> {
            if (!liveness.alive()) { promptDone(queueKey); result.denied("PERMISSION_CANCELLED", "The requesting app session is no longer active"); return; }
            // Re-read: an earlier prompt in the queue may have answered this method already.
            JSONObject current = MiniAppPolicyStore.get(getContext(), appId);
            String now = MiniAppPolicyStore.decide(current, policyMethod, capability);
            if (!MiniAppPolicyStore.ASK.equals(now)) {
                promptDone(queueKey);
                if (MiniAppPolicyStore.ALLOW.equals(now)) result.allowed("stored_allow");
                else result.denied("POLICY_DENIED", "Native API blocked for " + appId + ": " + policyMethod);
                return;
            }
            TrustedUiRegistry.Ticket ticket = TrustedUiRegistry.issueConsent(queueKey, appId, title, capability, policyMethod, summary, NATIVE_PROMPT_TIMEOUT_MS,
                (action, reason) -> main.post(() -> onNativePromptSettled(queueKey, appId, capability, policyMethod, action, reason, liveness, result)));
            if (!launchTrustedUi(ticket.nonce)) TrustedUiRegistry.cancel(ticket.nonce, "Trusted permission UI is unavailable");
            else main.postDelayed(() -> TrustedUiRegistry.cancel(ticket.nonce, "Native API permission request timed out"), NATIVE_PROMPT_TIMEOUT_MS + 10_000L);
        });
        pumpPrompts(queueKey);
    }

    private void onNativePromptSettled(String queueKey, String appId, String capability, String policyMethod, String action, String reason, Liveness liveness, GateResult result) {
        try {
            if (action == null) {
                boolean timedOut = reason != null && reason.toLowerCase(java.util.Locale.ROOT).contains("timed out");
                result.denied(timedOut ? "PERMISSION_TIMEOUT" : "PERMISSION_CANCELLED", reason == null || reason.isEmpty() ? "The permission prompt was dismissed" : reason);
                return;
            }
            // The user's answer goes straight into the native store; host JS never writes it.
            if ("allow_always".equals(action)) MiniAppPolicyStore.applyDecision(getContext(), appId, null, policyMethod, MiniAppPolicyStore.ALLOW);
            else if ("block_always".equals(action)) MiniAppPolicyStore.applyDecision(getContext(), appId, null, policyMethod, MiniAppPolicyStore.BLOCK);
            if ("block_once".equals(action) || "block_always".equals(action)) {
                result.denied("block_always".equals(action) ? "POLICY_BLOCKED_ALWAYS" : "POLICY_BLOCKED_ONCE", "Native API blocked by the host: " + policyMethod);
                return;
            }
            if (!"allow_once".equals(action) && !"allow_always".equals(action)) {
                result.denied("PERMISSION_CANCELLED", "Unknown permission answer");
                return;
            }
            JSONObject current = MiniAppPolicyStore.get(getContext(), appId);
            if (!liveness.alive() || current == null || !current.optBoolean("enabled", false)
                || MiniAppPolicyStore.BLOCK.equals(MiniAppPolicyStore.effectiveIgnoringEnabled(current, policyMethod, capability))) {
                result.denied("PERMISSION_CANCELLED", "Permission was revoked before the native operation started");
                return;
            }
            result.allowed(action);
        } catch (Exception error) {
            result.denied("PERMISSION_UI_FAILED", "The native permission decision could not be saved: " + message(error));
        } finally {
            promptDone(queueKey);
        }
    }

    private void pumpPrompts(String queueKey) {
        if (promptBusy.contains(queueKey)) return;
        ArrayDeque<Runnable> queue = promptQueues.get(queueKey);
        if (queue == null || queue.isEmpty()) { promptQueues.remove(queueKey); return; }
        promptBusy.add(queueKey);
        queue.poll().run();
    }

    private void promptDone(String queueKey) {
        if (!promptBusy.remove(queueKey)) return;
        main.post(() -> pumpPrompts(queueKey));
    }

    private void forwardRequest(String sessionId, String appId, String token, String origin, String request, MiniAppPolicyGate.Classified call, String authorization) {
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", appId);
        event.put("token", token);
        event.put("origin", origin);
        event.put("request", request);
        event.put("authorization", authorization);
        event.put("policyCapability", call.capability);
        event.put("policyMethod", call.policyMethod);
        notifyListeners("isolatedBrowserRequest", event, true);
    }

    private void denyRequest(String sessionId, String appId, String token, MiniAppPolicyGate.Classified call, String code, String reason) {
        IsolatedBrowserBrokerService.deliver(sessionId, MiniAppPolicyGate.denial(token, call.id, code, reason));
        JSObject event = new JSObject();
        event.put("sessionId", sessionId);
        event.put("appId", appId);
        event.put("method", call.policyMethod);
        event.put("capability", call.capability);
        event.put("code", code);
        event.put("message", reason);
        notifyListeners("isolatedBrowserPolicyDecision", event, false);
    }

    // ----- Native policy store API for host JS: read, register (never grants), lower, or
    // ----- request a raise that only the user can confirm in native trusted UI.

    @PluginMethod
    public void policyRegister(PluginCall call) {
        try {
            String appId = required(call, "appId");
            String integrity = required(call, "integrity");
            List<String> requested = new ArrayList<>();
            for (String capability : stringArray(call.getArray("requestedCapabilities"))) requested.add(capability);
            List<String> declared = new ArrayList<>();
            if (call.getArray("declaredKeys") != null) for (String key : stringArray(call.getArray("declaredKeys"))) declared.add(key);
            JSONObject legacy = call.getObject("legacy");
            resolvePolicy(call, MiniAppPolicyStore.register(getContext(), appId, integrity, requested, declared, legacy));
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void policyGet(PluginCall call) {
        try {
            JSONObject record = MiniAppPolicyStore.get(getContext(), required(call, "appId"));
            if (record == null) {
                JSObject result = new JSObject();
                result.put("policy", JSONObject.NULL);
                call.resolve(result);
            } else resolvePolicy(call, record);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void policySetDecision(PluginCall call) {
        try {
            String appId = required(call, "appId");
            String decision = required(call, "decision");
            String capability = call.getString("capability");
            String method = call.getString("method");
            if ((capability == null) == (method == null)) throw new IllegalArgumentException("Pass exactly one of capability or method");
            JSONObject record = MiniAppPolicyStore.get(getContext(), appId);
            if (record == null) throw new IllegalStateException("No native policy exists for this app");
            if (!MiniAppPolicyStore.isEscalation(record, capability, method, decision)) {
                resolvePolicy(call, MiniAppPolicyStore.applyDecision(getContext(), appId, capability, method, decision));
                return;
            }
            String target = method != null ? method : capability;
            confirmNatively(appId, call.getString("appName", appId), method != null ? MiniAppPolicyStore.capabilityForPolicyMethod(method) : capability, target,
                "Change this permission to: " + decision + ". Choose Allow to confirm.",
                () -> MiniAppPolicyStore.applyDecision(getContext(), appId, capability, method, decision), call);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    @PluginMethod
    public void policySetEnabled(PluginCall call) {
        try {
            String appId = required(call, "appId");
            boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
            JSONObject record = MiniAppPolicyStore.get(getContext(), appId);
            if (record == null) throw new IllegalStateException("No native policy exists for this app");
            if (!enabled || record.optBoolean("enabled", false)) {
                resolvePolicy(call, MiniAppPolicyStore.setEnabled(getContext(), appId, enabled));
                return;
            }
            confirmNatively(appId, call.getString("appName", appId), "app", "enable",
                "Turn this app back on? Its permissions stay as they are. Choose Allow to confirm.",
                () -> MiniAppPolicyStore.setEnabled(getContext(), appId, true), call);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    /**
     * Key-based shared storage: the reader redeemed an access key the owner generated. Host
     * JS verified the key; this adds the reader's sread:/swrite: grants only after the user
     * confirms in native trusted UI. The keys are built here from validated ids, so host JS
     * cannot smuggle any other policy key in.
     */
    @PluginMethod
    public void policyAddShareGrant(PluginCall call) {
        try {
            String appId = required(call, "appId");
            String owner = required(call, "owner");
            String store = required(call, "store");
            List<String> keys = shareGrantKeys(appId, owner, store, required(call, "access"));
            JSONObject record = MiniAppPolicyStore.get(getContext(), appId);
            if (record == null) throw new IllegalStateException("No native policy exists for this app");
            if (MiniAppPolicyStore.hasShareGrants(record, keys)) { resolvePolicy(call, record); return; }
            String access = call.getString("access");
            String verb = "read".equals(access) ? "read" : "write".equals(access) ? "write to (but not read)" : "read and write";
            String ownerName = call.getString("ownerName", owner);
            if (ownerName.length() > 80) ownerName = ownerName.substring(0, 80);
            confirmNatively(appId, call.getString("appName", appId), "dataSharing", owner + " / " + store,
                "Let this app " + verb + " the \"" + store + "\" storage shared by " + ownerName + " (" + owner + ")? It used an access key from that app. Choose Allow to confirm.",
                () -> MiniAppPolicyStore.addShareGrants(getContext(), appId, keys), call);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    /** Removes a reader's grants for one owner store (revoke / release). Lowering: no prompt. */
    @PluginMethod
    public void policyRemoveShareGrant(PluginCall call) {
        try {
            String appId = required(call, "appId");
            List<String> keys = shareGrantKeys(appId, required(call, "owner"), required(call, "store"), call.getString("access", "readwrite"));
            JSONObject record = MiniAppPolicyStore.removeShareGrants(getContext(), appId, keys);
            if (record == null) {
                JSObject result = new JSObject();
                result.put("policy", JSONObject.NULL);
                call.resolve(result);
            } else resolvePolicy(call, record);
        } catch (Exception error) { call.reject(message(error), error); }
    }

    private static List<String> shareGrantKeys(String appId, String owner, String store, String access) {
        List<String> keys = new ArrayList<>();
        if ("read".equals(access) || "readwrite".equals(access)) keys.add(MiniAppPolicyKeys.keyFor("sread", appId, owner, store));
        if ("write".equals(access) || "readwrite".equals(access)) keys.add(MiniAppPolicyKeys.keyFor("swrite", appId, owner, store));
        if (keys.isEmpty() || keys.contains(null)) throw new IllegalArgumentException("Invalid share grant");
        return keys;
    }

    /** Iframe fallback (no isolated renderer): the same native decision, prompt included. */
    @PluginMethod
    public void authorizeCall(PluginCall call) {
        try {
            String appId = required(call, "appId");
            String policyMethod = required(call, "method");
            String capability = MiniAppPolicyStore.capabilityForPolicyMethod(policyMethod);
            if (capability == null) { call.reject("Native API is not exposed to App Browser: " + policyMethod, "POLICY_DENIED"); return; }
            String summary = call.getString("argumentSummary", "");
            if (summary.length() > 300) summary = summary.substring(0, 300);
            final String finalSummary = summary;
            main.post(() -> decideNatively("iframe:" + appId, appId, call.getString("appName", appId), capability, policyMethod, finalSummary, () -> true,
                new GateResult() {
                    @Override public void allowed(String authorization) {
                        JSObject result = new JSObject();
                        result.put("authorization", authorization);
                        result.put("capability", capability);
                        call.resolve(result);
                    }
                    @Override public void denied(String code, String reason) { call.reject(reason, code); }
                }));
        } catch (Exception error) { call.reject(message(error), error); }
    }

    private interface PolicyChange { JSONObject apply() throws Exception; }

    private void confirmNatively(String appId, String appName, String capability, String target, String summary, PolicyChange change, PluginCall call) {
        String queueKey = "policy:" + appId;
        main.post(() -> {
            ArrayDeque<Runnable> queue = promptQueues.get(queueKey);
            if (queue == null) { queue = new ArrayDeque<>(); promptQueues.put(queueKey, queue); }
            if (queue.size() >= MAX_QUEUED_PROMPTS) { call.reject("Too many permission changes are waiting", "RATE_LIMITED"); return; }
            queue.add(() -> {
                TrustedUiRegistry.Ticket ticket = TrustedUiRegistry.issueConsent(queueKey, appId, appName, capability == null ? "app" : capability, target, summary, NATIVE_PROMPT_TIMEOUT_MS, (action, reason) -> main.post(() -> {
                    try {
                        if ("allow_once".equals(action) || "allow_always".equals(action)) resolvePolicy(call, change.apply());
                        else call.reject(reason == null || reason.isEmpty() ? "The permission change was not confirmed" : reason, "POLICY_CHANGE_DECLINED");
                    } catch (Exception error) {
                        call.reject(message(error), error);
                    } finally {
                        promptDone(queueKey);
                    }
                }));
                if (!launchTrustedUi(ticket.nonce)) TrustedUiRegistry.cancel(ticket.nonce, "Trusted permission UI is unavailable");
                else main.postDelayed(() -> TrustedUiRegistry.cancel(ticket.nonce, "The permission change timed out"), NATIVE_PROMPT_TIMEOUT_MS + 10_000L);
            });
            pumpPrompts(queueKey);
        });
    }

    private static void resolvePolicy(PluginCall call, JSONObject record) throws Exception {
        JSObject result = new JSObject();
        result.put("policy", MiniAppPolicyStore.publicView(record));
        call.resolve(result);
    }

    /** The slot's info button asked for the panel. appId comes from the broker's host record. */
    @Override public void onPanelOpen(String sessionId, String appId) {
        MiniSession open = activeMiniSession(sessionId, appId);
        if (open == null) return;
        String title = open.title == null ? "Mini app" : open.title;
        TrustedUiRegistry.Ticket ticket = TrustedUiRegistry.issuePanel(sessionId, appId, title);
        if (ticket != null && !launchTrustedUi(ticket.nonce)) TrustedUiRegistry.cancel(ticket.nonce, "unavailable");
    }

    /**
     * The slot's WebView asked for web-platform permissions (getUserMedia, geolocation, file
     * picker). The ask names resource kinds only; each kind is decided here, in the host, under
     * its own policy key (web.&lt;kind&gt;) through the same native path as broker calls: stored
     * allow / block, else the trusted prompt in MiniAppTrustedUiActivity. Allowed kinds that need
     * an Android runtime permission get it from MiniAppRuntimePermissionActivity (host process).
     * The slot only ever receives the final list and applies it to the WebView request.
     */
    @Override public void onSlotEvent(String sessionId, String appId, String event, String dataJson) {
        JSObject payload = new JSObject();
        payload.put("sessionId", sessionId);
        payload.put("appId", appId);
        payload.put("event", event);
        try { payload.put("data", new JSObject(dataJson)); } catch (Exception error) { payload.put("data", new JSObject()); }
        notifyListeners("isolatedBrowserSlotEvent", payload);
    }

    @Override public void onWebPermissionAsk(String sessionId, String appId, String askId, List<String> kinds) {
        if (Looper.myLooper() != Looper.getMainLooper()) { main.post(() -> onWebPermissionAsk(sessionId, appId, askId, kinds)); return; }
        MiniSession open = activeMiniSession(sessionId, appId);
        if (open == null || !IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) {
            IsolatedBrowserBrokerService.sendWebPermissionDecision(sessionId, askId, java.util.Collections.emptyList());
            return;
        }
        String title = open.title == null ? appId : open.title;
        decideWebPermissions(sessionId, appId, title, askId, new ArrayList<>(kinds), 0, new ArrayList<>());
    }

    private void decideWebPermissions(String sessionId, String appId, String title, String askId, List<String> kinds, int index, List<String> allowed) {
        if (index >= kinds.size()) { finishWebPermissions(sessionId, appId, askId, allowed); return; }
        String kind = kinds.get(index);
        decideNatively(sessionId, appId, title, kind, "web." + kind, webPermissionSummary(kind),
            () -> IsolatedBrowserBrokerService.isRegistered(sessionId, appId),
            new GateResult() {
                @Override public void allowed(String authorization) {
                    allowed.add(kind);
                    decideWebPermissions(sessionId, appId, title, askId, kinds, index + 1, allowed);
                }
                @Override public void denied(String code, String message) {
                    decideWebPermissions(sessionId, appId, title, askId, kinds, index + 1, allowed);
                }
            });
    }

    private void finishWebPermissions(String sessionId, String appId, String askId, List<String> allowed) {
        List<String> runtime = new ArrayList<>();
        for (String kind : allowed) runtime.addAll(androidPermissionsFor(kind));
        if (allowed.isEmpty() || runtime.isEmpty() || !IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) {
            IsolatedBrowserBrokerService.sendWebPermissionDecision(sessionId, askId, IsolatedBrowserBrokerService.isRegistered(sessionId, appId) ? allowed : java.util.Collections.emptyList());
            return;
        }
        MiniAppRuntimePermissionActivity.request(getContext(), runtime, granted -> {
            List<String> result = new ArrayList<>();
            for (String kind : allowed) {
                List<String> needed = androidPermissionsFor(kind);
                boolean ok = needed.isEmpty();
                // Geolocation works with either precise or approximate location.
                for (String permission : needed) if (granted.contains(permission)) ok = true;
                if (ok) result.add(kind);
            }
            if (!IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) result.clear();
            IsolatedBrowserBrokerService.sendWebPermissionDecision(sessionId, askId, result);
        });
    }

    /** Visible for tests: the Android runtime permissions a web permission kind needs (any one of them is enough). */
    static List<String> androidPermissionsFor(String kind) {
        List<String> out = new ArrayList<>();
        if ("microphone".equals(kind)) out.add(android.Manifest.permission.RECORD_AUDIO);
        else if ("cameraCapture".equals(kind)) out.add(android.Manifest.permission.CAMERA);
        else if ("geolocation".equals(kind)) {
            out.add(android.Manifest.permission.ACCESS_FINE_LOCATION);
            out.add(android.Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        return out;
    }

    private static String webPermissionSummary(String kind) {
        switch (kind) {
            case "microphone": return "Use your microphone in the page (getUserMedia audio)";
            case "cameraCapture": return "Use your camera in the page (getUserMedia video)";
            case "geolocation": return "Read your location in the page (navigator.geolocation)";
            case "fileChooser": return "Open the file picker (<input type=file>); only the files you pick are shared";
            default: return kind;
        }
    }

    /**
     * TrustedUiRegistry.PanelBridge: a panel action from the HOST-process panel. Forwarded
     * to the host bridge as the existing isolatedBrowserPanelRequest event; the session
     * and app id come from the ticket the host issued, never from a mini app.
     */
    @Override public void request(String sessionId, String appId, String action, String payloadJson, MiniAppControlPanel.Callback callback) {
        if (activeMiniSession(sessionId, appId) == null || !IsolatedBrowserBrokerService.isRegistered(sessionId, appId)) {
            callback.done(null, "The app session is not available");
            return;
        }
        if ("setCapability".equals(action) || "setMethod".equals(action)) {
            // The tap happened in the host-drawn trusted panel, so the native store applies
            // it directly; the host bridge is then told so it can refresh and revoke.
            try {
                JSONObject body = new JSONObject(payloadJson == null || payloadJson.isEmpty() ? "{}" : payloadJson);
                String decision = body.optString("decision", "");
                if ("setCapability".equals(action)) MiniAppPolicyStore.applyDecision(getContext(), appId, body.optString("capability", ""), null, decision);
                else MiniAppPolicyStore.applyDecision(getContext(), appId, null, body.optString("method", ""), decision);
            } catch (Exception error) {
                callback.done(null, message(error));
                return;
            }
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
        MiniSession open = activeMiniSession(sessionId, null);
        if (open == null) return;
        if (!IsolatedBrowserBrokerService.requestClientClose(sessionId)) {
            IsolatedBrowserBrokerService.unregisterSession(sessionId, true);
            JSObject event = new JSObject();
            event.put("sessionId", sessionId);
            event.put("appId", open.appId);
            event.put("state", "closed");
            event.put("reason", "closed from the app panel");
            notifyListeners("isolatedBrowserStatus", event, true);
            clearMiniSession(sessionId);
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
            clearMiniSession(sessionId);
            endSessionHousekeeping();
            return;
        }
        notifyListeners("isolatedBrowserStatus", event, true);
        if ("processGone".equals(state)) {
            // Crash recovery: the slot's process is gone; no consent UI may outlive it.
            endTrustedUi(sessionId, "The mini-app process exited");
            MiniAppProcessSlots.forget(IsolatedBrowserBrokerService.slotOf(sessionId), appId);
            MiniAppResourceWatchdog.resetSlot(IsolatedBrowserBrokerService.slotOf(sessionId));
            IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
            clearMiniSession(sessionId);
            endSessionHousekeeping();
        }
        if ("closed".equals(state)) {
            IsolatedBrowserBrokerService.unregisterSession(sessionId, false);
            clearMiniSession(sessionId);
            endSessionHousekeeping();
        }
    }

    // Session over: release the kill-protection and (RAM permitting) pre-warm the
    // isolated process again so the NEXT open is warm too.
    private void endSessionHousekeeping() {
        // Other mini apps may still be open (in the background): keep the host protected.
        if (!miniSessions.isEmpty() || activeRemoteSessionId != null) return;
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
        clearMiniSession(sessionId);
        endSessionHousekeeping();
    }

    @Override public boolean hasActiveSession() {
        return !miniSessions.isEmpty() || activeRemoteSessionId != null;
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
