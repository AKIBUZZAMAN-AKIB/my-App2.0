package dev.nativekit.isolatedbrowser;

import android.app.IntentService;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;
import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.webkit.WebView;

import androidx.webkit.ProfileStore;
import androidx.webkit.WebStorageCompat;
import androidx.webkit.WebViewFeature;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Runs in the WebView process that owns the data, so it is removed from the correct
 * data directory. The base class runs in :nativekit_isolated (remote browser, and
 * mini-app profiles created before per-app processes); each SlotN subclass runs in
 * the matching :nativekit_appN mini-app process and data directory.
 */
@SuppressWarnings("deprecation")
public class IsolatedStorageCleanupService extends IntentService {
    public static final class Slot0 extends IsolatedStorageCleanupService { @Override int processSlot() { return 0; } }
    public static final class Slot1 extends IsolatedStorageCleanupService { @Override int processSlot() { return 1; } }
    public static final class Slot2 extends IsolatedStorageCleanupService { @Override int processSlot() { return 2; } }
    public static final class Slot3 extends IsolatedStorageCleanupService { @Override int processSlot() { return 3; } }

    static final String LEGACY_DATA_DIRECTORY_SUFFIX = "nativekit-isolated-v1";

    /** -1 for the shared :nativekit_isolated process. */
    int processSlot() { return -1; }

    static final String EXTRA_APP_ID = "appId";
    static final String EXTRA_RESULT = "result";
    static final String EXTRA_MODE = "mode";
    static final int RESULT_OK = 0;
    static final int RESULT_ERROR = 1;

    private final Handler main = new Handler(Looper.getMainLooper());

    public IsolatedStorageCleanupService() { super("NativeKitIsolatedStorageCleanup"); }

    @Override protected void onHandleIntent(Intent intent) {
        ResultReceiver receiver = intent == null ? null : intent.getParcelableExtra(EXTRA_RESULT);
        try {
            if (Build.VERSION.SDK_INT < 28 || intent == null) throw new IllegalStateException("Isolated data cleanup requires Android API 28 or newer");
            int slot = processSlot();
            try { WebView.setDataDirectorySuffix(slot < 0 ? LEGACY_DATA_DIRECTORY_SUFFIX : MiniAppProcessSlots.dataDirectorySuffix(slot)); }
            catch (IllegalStateException ignored) { /* This process has already initialized this same suffix. */ }
            if ("all".equals(intent.getStringExtra(EXTRA_MODE))) {
                if (slot >= 0) throw new IllegalStateException("Browser-wide cleanup runs only in the remote browser process");
                clearEverything(intent.getBooleanExtra("history", true), intent.getBooleanExtra("siteData", true), intent.getBooleanExtra("cache", true));
                if (receiver != null) receiver.send(RESULT_OK, Bundle.EMPTY);
                return;
            }
            String appId = intent.getStringExtra(EXTRA_APP_ID);
            if (appId == null || appId.isEmpty()) throw new IllegalArgumentException("Missing appId");
            if (slot >= 0 && MiniAppProcessSlots.slotFor(appId) != slot) throw new IllegalStateException("App data cleanup sent to the wrong process slot");
            deleteBrowserData(appId);
            if (receiver != null) receiver.send(RESULT_OK, Bundle.EMPTY);
        } catch (Exception error) {
            if (receiver != null) {
                Bundle data = new Bundle();
                data.putString("error", error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage());
                receiver.send(RESULT_ERROR, data);
            }
        }
    }

    /** "Clear browsing data" for the whole isolated browser process (the only process that loads arbitrary web pages). */
    private void clearEverything(boolean history, boolean siteData, boolean cache) throws Exception {
        if (history) {
            BrowserStore store = new BrowserStore(getApplicationContext());
            store.clearHistory();
            if (!store.history().isEmpty()) throw new IllegalStateException("Browser history still present after clear");
        }
        AtomicReference<Exception> failure = new AtomicReference<>();
        CountDownLatch finished = new CountDownLatch(1);
        main.post(() -> {
            try {
                CookieManager cm = CookieManager.getInstance();
                if (siteData) {
                    cm.removeAllCookies(ok -> { cm.flush(); finished.countDown(); });
                    WebStorage.getInstance().deleteAllData();
                } else finished.countDown();
                WebView view = new WebView(getApplicationContext());
                if (cache) view.clearCache(true);
                if (history) view.clearHistory();
                view.clearFormData();
                android.webkit.WebViewDatabase.getInstance(getApplicationContext()).clearHttpAuthUsernamePassword();
                view.destroy();
            } catch (Exception error) { failure.set(error); finished.countDown(); }
        });
        if (!finished.await(15, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out while clearing cookies");
        if (failure.get() != null) throw failure.get();
        if (siteData && CookieManager.getInstance().hasCookies()) throw new IllegalStateException("Cookies still present after removeAllCookies");
    }

    private void deleteBrowserData(String appId) throws Exception {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            deleteProfileWithRetry(IsolatedAppStore.profileName(appId));
            return;
        }
        String host = IsolatedAppStore.originHost(appId);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            deleteSiteData(host);
            return;
        }
        // Compatibility path for older WebView providers. The per-app origin still prevents cross-app conflicts.
        WebStorage.getInstance().deleteOrigin("https://" + host);
        CookieManager cookies = CookieManager.getInstance();
        String origin = "https://" + host;
        String values = cookies.getCookie(origin);
        if (values != null) for (String pair : values.split(";")) {
            String name = pair.trim().split("=", 2)[0];
            if (!name.isEmpty()) cookies.setCookie(origin, name + "=; Max-Age=0; Path=/; Secure; SameSite=Strict");
        }
        cookies.flush();
    }

    private void deleteProfileWithRetry(String profileName) throws Exception {
        Exception last = null;
        for (int attempt = 0; attempt < 32; attempt++) {
            AtomicReference<Exception> failure = new AtomicReference<>();
            CountDownLatch finished = new CountDownLatch(1);
            main.post(() -> {
                try { ProfileStore.getInstance().deleteProfile(profileName); }
                catch (Exception error) { failure.set(error); }
                finally { finished.countDown(); }
            });
            if (!finished.await(2, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out while scheduling WebView profile deletion");
            if (failure.get() == null) return;
            last = failure.get();
            if (!(last instanceof IllegalStateException)) throw last;
            Thread.sleep(250L);
        }
        throw new IllegalStateException("Per-app WebView profile is still in use", last);
    }

    private void deleteSiteData(String host) throws Exception {
        AtomicReference<Exception> failure = new AtomicReference<>();
        CountDownLatch finished = new CountDownLatch(1);
        main.post(() -> {
            try {
                WebStorageCompat.deleteBrowsingDataForSite(WebStorage.getInstance(), host, finished::countDown);
            } catch (Exception error) {
                failure.set(error);
                finished.countDown();
            }
        });
        if (!finished.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out while deleting isolated site data");
        if (failure.get() != null) throw failure.get();
    }
}
