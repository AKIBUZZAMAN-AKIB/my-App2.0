package com.myapp.suite;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import java.util.Locale;

public class MainActivity extends BridgeActivity {

    private int lastInsetTop = 0;
    private int lastInsetRight = 0;
    private int lastInsetBottom = 0;
    private int lastInsetLeft = 0;
    // IME (on-screen keyboard) bottom inset in px, measured from the window's
    // bottom edge, as WindowInsets report it. 0 while the keyboard is closed.
    private int lastImeBottom = 0;
    // The same value read from the visible display frame, only for devices whose
    // WindowInsets never report the IME.
    private int fallbackImeBottom = 0;
    // True once WindowInsets reported a visible IME. From then on they are the
    // only source and the visible-frame fallback stays out of it (it used to
    // overrule them and put the WebView back under the keyboard).
    private boolean imeInsetsSeen = false;
    private int lastKeyboardHeight = 0;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        installCrashLogger();
        super.onCreate(savedInstanceState);

        // BLEND MODE (owner-tested): transparent system bars must carry the PAGE
        // colors, so the window is full edge-to-edge here. Without this the decor's
        // dark windowBackground showed through the transparent bars — users saw a
        // permanent dark strip instead of the page.
        applyBlendWindow();
        installFullscreenImmersiveWatcher();
        installImmersiveJsBridge();
        installImeFallback();

        // Deterministic safe-area bridge: read the insets and publish them as
        // --safe-area-inset-* CSS variables. The keyboard has exactly ONE owner:
        // applyImeInset() below (SystemBars insetsHandling=disable, and the IME
        // inset is removed before it reaches the views under the decor), so the
        // keyboard can never shrink the viewport twice.
        View decor = getWindow().getDecorView();
        ViewCompat.setOnApplyWindowInsetsListener(decor, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            lastInsetTop = bars.top;
            lastInsetRight = bars.right;
            lastInsetBottom = bars.bottom;
            lastInsetLeft = bars.left;
            // KEYBOARD: edge-to-edge means the system never resizes the window
            // for the IME, so the WebView itself is shrunk to end at the top of
            // the keyboard (applyImeInset): fixed composers and 100dvh layouts
            // follow it like in a phone browser. The manifest asks for
            // adjustResize so this inset is dispatched on every Android version.
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime()) && ime.bottom > 0;
            if (imeVisible) imeInsetsSeen = true;
            lastImeBottom = imeVisible ? ime.bottom : 0;
            applyImeInset();
            injectSafeAreaCss();
            if (!imeVisible) return insets;
            try {
                // The WebView is already shrunk: nothing below the decor may lift
                // the page for the keyboard a second time.
                return new WindowInsetsCompat.Builder(insets)
                        .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
                        .build();
            } catch (Throwable ignored) {
                return insets;
            }
        });
        ViewCompat.requestApplyInsets(decor);

        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView webView) {
                applyImeInset();
                injectSafeAreaCss();
            }
        });
    }

    // Capture any uncaught exception in the app process to a durable file + Logcat so a
    // background/foreground crash (e.g. a widget provider render or the floating service)
    // can be inspected on-device even though the app "just closes". We write first, then
    // delegate to the previous handler so normal crash reporting still runs.
    private void installCrashLogger() {
        try {
            final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
            Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
                try {
                    String nl = System.lineSeparator();
                    StringBuilder sb = new StringBuilder();
                    sb.append("=== NativeKit crash ").append(new java.util.Date()).append(" ===").append(nl);
                    sb.append("thread: ").append(thread == null ? "?" : thread.getName()).append(nl);
                    String stack = android.util.Log.getStackTraceString(throwable);
                    sb.append(stack).append(nl).append(nl);
                    java.io.File dir = getExternalFilesDir(null);
                    if (dir == null) dir = getFilesDir();
                    if (dir != null) {
                        java.io.File f = new java.io.File(dir, "nk_crash.log");
                        java.io.FileWriter writer = null;
                        try {
                            writer = new java.io.FileWriter(f, true);
                            writer.write(sb.toString());
                        } finally {
                            if (writer != null) writer.close();
                        }
                    }
                    android.util.Log.e("NativeKit", "Uncaught exception captured:" + nl + stack);
                } catch (Throwable ignored) {}
                if (previous != null) previous.uncaughtException(thread, throwable);
                else android.os.Process.killProcess(android.os.Process.myPid());
            });
        } catch (Throwable ignored) {}
    }

    private void applyBlendWindow() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (android.os.Build.VERSION.SDK_INT >= 26) {
            getWindow().getAttributes().layoutInDisplayCutoutMode = 1; // SHORT_EDGES
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        applyBlendWindow(); // re-apply if the theme/system reset bar colors
        applyBarsTone();    // and keep the icon tone the page asked for
    }

    // FULLSCREEN IMMERSIVE: when HTML content (e.g. a video) calls the HTML5
    // fullscreen API, Android's WebChromeClient.onShowCustomView adds a NEW top-level
    // view onto the decor. With our transparent bars that overlay would let the
    // phone's nav buttons float ON TOP of the page's own bottom buttons. So while
    // fullscreen is active we hide the system bars (immersive sticky: a swipe
    // reveals them translucently and they auto-hide again).
    private boolean decorWatcherArmed = false;
    private android.view.View fullscreenView = null;

    private void installFullscreenImmersiveWatcher() {
        final ViewGroup decorView = (ViewGroup) getWindow().getDecorView();
        decorView.setOnHierarchyChangeListener(new ViewGroup.OnHierarchyChangeListener() {
            @Override public void onChildViewAdded(View parent, View child) {
                if (!decorWatcherArmed || child == decorView) return;
                if (!isTrueFullscreenOverlay(child)) return;
                fullscreenView = child;
                applyImmersive(true);
            }
            @Override public void onChildViewRemoved(View parent, View child) {
                if (!decorWatcherArmed) return;
                if (child == fullscreenView) {
                    fullscreenView = null;
                    applyImmersive(false);
                    applyBlendWindow();
                }
            }
        });
        decorView.post(() -> decorWatcherArmed = true); // ignore the initial layout children
    }

    private boolean isTrueFullscreenOverlay(android.view.View child) {
        if (child.getVisibility() != android.view.View.VISIBLE) return false;
        int h = getWindow().getDecorView().getHeight();
        int w = getWindow().getDecorView().getWidth();
        if (h <= 0 || w <= 0) {
            h = getResources().getDisplayMetrics().heightPixels;
            w = getResources().getDisplayMetrics().widthPixels;
        }
        ViewGroup.LayoutParams lp = child.getLayoutParams();
        if (lp == null) return false;
        boolean matchH = lp.height == ViewGroup.LayoutParams.MATCH_PARENT || lp.height >= (int) (h * 0.7f);
        boolean matchW = lp.width == ViewGroup.LayoutParams.MATCH_PARENT || lp.width >= (int) (w * 0.7f);
        return matchH && matchW;
    }

    // ELEMENT-FULLSCREEN bridge: Chromium WebView handles requestFullscreen() on a
    // plain element INTERNALLY (no onShowCustomView ever fires), so the page tells
    // us via fullscreenchange → this JS interface. Immersive only on TRUE fullscreen.
    private void installImmersiveJsBridge() {
        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv == null) return;
        wv.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void setFullscreen(final boolean on) {
                runOnUiThread(() -> applyImmersive(on));
            }

            // System-bar icon tone. The shell samples the page's own background
            // and reports whether it is light or dark, so the clock and the
            // device/navigation buttons stay readable on every page instead of
            // always assuming a dark UI.
            @JavascriptInterface
            public void setBarsTone(final String tone) {
                final boolean lightIcons = "light".equals(tone);
                runOnUiThread(() -> {
                    lightSystemBarIcons = lightIcons;
                    applyBarsTone();
                });
            }
        }, "NativeKitImmersive");
        installProJsBridge(wv);
    }

    /**
     * The three things a WebView cannot do on its own: ask for the microphone, run a
     * real fingerprint check, and hand a file to another app. One interface, so the
     * page calls a name it can rely on instead of sniffing the platform.
     */
    private void installProJsBridge(final WebView web) {
        if (web == null) return;
        web.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public boolean micGranted() {
                return androidx.core.content.ContextCompat.checkSelfPermission(MainActivity.this,
                        android.Manifest.permission.RECORD_AUDIO)
                        == android.content.pm.PackageManager.PERMISSION_GRANTED;
            }

            @JavascriptInterface
            public void requestMic() {
                runOnUiThread(() -> androidx.core.app.ActivityCompat.requestPermissions(
                        MainActivity.this,
                        new String[]{ android.Manifest.permission.RECORD_AUDIO }, 4301));
            }

            @JavascriptInterface
            public String biometricState() {
                int st = BiometricGate.state(MainActivity.this);
                if (st == BiometricGate.READY) return "ready";
                return st == BiometricGate.NEEDS_ENROLMENT ? "enrol" : "none";
            }

            /** Approve one action. The answer comes back as a page callback, once. */
            @JavascriptInterface
            public void confirmBiometric(final String id, final String title, final String reason) {
                runOnUiThread(() -> BiometricGate.confirm(MainActivity.this, title, reason,
                        approved -> web.evaluateJavascript(
                                "window.__nativeConfirm && window.__nativeConfirm(" + approved + ")", null)));
            }

            @JavascriptInterface
            public boolean openFile(String path) {
                return FileOpener.open(MainActivity.this, new java.io.File(path));
            }
        }, "NativeKitPro");
    }

    // true = dark icons (light background), false = light icons (dark background).
    private boolean lightSystemBarIcons = false;

    private void applyBarsTone() {
        WindowInsetsControllerCompat controller = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(lightSystemBarIcons);
        controller.setAppearanceLightNavigationBars(lightSystemBarIcons);
    }

    private void applyImmersive(boolean active) {
        WindowInsetsControllerCompat ic = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        if (active) {
            ic.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            ic.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            ic.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    private int appliedImeHeight = -1;

    /** The keyboard's bottom inset in px from the one source this device uses. */
    private int currentImeBottom() {
        return imeInsetsSeen ? lastImeBottom : fallbackImeBottom;
    }

    /**
     * Edge-to-edge (targetSdk 35+) stops the system from resizing the window for
     * the keyboard, so the WebView itself has to shrink: the same reflow a phone
     * browser does. The new height ends exactly at the top of the keyboard,
     * measured in window coordinates, so if a system ever does resize the window
     * itself, nothing is covered and the WebView simply stays match_parent
     * (no double lift).
     */
    private void applyImeInset() {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        android.view.ViewParent rawParent = webView.getParent();
        if (!(rawParent instanceof View)) return;
        View parent = (View) rawParent;
        android.view.ViewGroup.LayoutParams params = webView.getLayoutParams();
        if (params == null) return;

        int imeBottom = Math.max(0, currentImeBottom());
        lastKeyboardHeight = imeBottom > 0 ? Math.max(0, imeBottom - lastInsetBottom) : 0;
        int height = android.view.ViewGroup.LayoutParams.MATCH_PARENT;
        if (imeBottom > 0) {
            int full = parent.getHeight();
            int windowHeight = getWindow().getDecorView().getHeight();
            if (full <= 0 || windowHeight <= 0) return;   // not laid out yet; the next pass fixes it
            int[] at = new int[2];
            parent.getLocationInWindow(at);
            int available = (windowHeight - imeBottom) - at[1];
            if (available <= 0) return;
            if (available < full) height = available;
        }
        if (appliedImeHeight == height) return;
        appliedImeHeight = height;
        params.height = height;
        webView.setLayoutParams(params);
        webView.requestLayout();
    }

    /**
     * Safety net for devices that never dispatch IME window insets to the view
     * tree: the visible display frame still knows how much the keyboard covers
     * (adjustResize makes it include the IME). As soon as the insets report the
     * keyboard even once, they win and this listener does nothing, so the two
     * sources can never fight over the WebView's height.
     */
    private void installImeFallback() {
        View root = getWindow().getDecorView();
        root.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
            if (imeInsetsSeen) return;
            android.graphics.Rect frame = new android.graphics.Rect();
            root.getWindowVisibleDisplayFrame(frame);
            int obscured = root.getHeight() - frame.bottom;
            int threshold = Math.round(120 * getResources().getDisplayMetrics().density);
            int keyboard = obscured >= threshold ? obscured : 0;
            if (keyboard == fallbackImeBottom) return;
            fallbackImeBottom = keyboard;
            applyImeInset();
            injectSafeAreaCss();
        });
    }

    private void injectSafeAreaCss() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        float density = getResources().getDisplayMetrics().density;
        int top = Math.round(lastInsetTop / density);
        int right = Math.round(lastInsetRight / density);
        boolean keyboardOpen = currentImeBottom() > 0;
        // While the keyboard is open the WebView ends at its top edge, far above
        // the navigation bar, so there is no bottom inset left to clear.
        int bottom = keyboardOpen ? 0 : Math.round(lastInsetBottom / density);
        int left = Math.round(lastInsetLeft / density);
        int keyboard = keyboardOpen ? Math.max(1, Math.round(lastKeyboardHeight / density)) : 0;
        String script = String.format(Locale.US,
                "(function(){try{var s=document.documentElement.style;"
                        + "s.setProperty('--safe-area-inset-top','%dpx');"
                        + "s.setProperty('--safe-area-inset-right','%dpx');"
                        + "s.setProperty('--safe-area-inset-bottom','%dpx');"
                        + "s.setProperty('--safe-area-inset-left','%dpx');"
                        + "s.setProperty('--keyboard-height','%dpx');"
                        + "s.setProperty('--keyboard-visible','%d');"
                        + "var h=document.documentElement;"
                        + "if(h){h.classList.toggle('nk-keyboard',%d===1);}"
                        + "}catch(e){}})();",
                top, right, bottom, left, keyboard, keyboard > 0 ? 1 : 0, keyboard > 0 ? 1 : 0);
        getBridge().executeOnMainThread(() -> {
            WebView webView = getBridge().getWebView();
            if (webView != null) webView.evaluateJavascript(script, null);
        });
    }
}
