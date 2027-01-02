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

    // STATUS BAR, for every page with no per-page code: the WebView starts BELOW
    // the status bar (a top margin of the real inset) and the strip above it is
    // painted in the colour at the top of the page, so no header can ever slide
    // under the clock. Pages then see a top inset of 0, so headers that already
    // add var(--safe-area-inset-top) or env() get no double gap.
    // A page that wants to draw under the status bar itself (Home, with its
    // animated backgrounds) opts in with <meta name="nk-edge-to-edge" content="on">
    // and gets the real inset published instead, exactly as before.
    private boolean edgeToEdgePage = false;
    private int topStripColor = 0xFF060B16;
    private int appliedTopMargin = -1;

    /**
     * A calendar reminder notification carries nkRoute ("calendar.html") when tapped: open that
     * page. Warm start: onNewIntent. Cold start: after the first page has had a moment to load.
     */
    private boolean reminderRouteReady = false;

    private void openReminderRoute(android.content.Intent intent, long delayMs) {
        if (intent == null) return;
        final String route = intent.getStringExtra("nkRoute");
        if (route == null || !route.matches("[A-Za-z0-9_-]+\\.html")) return;
        intent.removeExtra("nkRoute");
        getWindow().getDecorView().postDelayed(() -> {
            try {
                WebView web = getBridge().getWebView();
                String current = web.getUrl();
                if (current != null && current.contains("/" + route)) return;
                web.loadUrl(getBridge().getLocalUrl() + "/" + route);
            } catch (Throwable ignored) { /* bridge not ready: the app just opens normally */ }
        }, delayMs);
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        // BridgeActivity.onCreate() calls this once itself: the cold start is handled in onCreate.
        if (reminderRouteReady) openReminderRoute(intent, 0);
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        installCrashLogger();
        super.onCreate(savedInstanceState);
        reminderRouteReady = true;
        openReminderRoute(getIntent(), 900);

        // BLEND MODE (owner-tested): transparent system bars must carry the PAGE
        // colors, so the window is full edge-to-edge here. Without this the decor's
        // dark windowBackground showed through the transparent bars — users saw a
        // permanent dark strip instead of the page.
        applyBlendWindow();
        // KEYBOARD = COVER, NEVER RESIZE. The window is never resized or panned
        // for the keyboard (API 30+): the WebView keeps one fixed size, the
        // keyboard simply covers the bottom of it, exactly like a phone browser
        // with interactive-widget=resizes-visual. The IME inset is still
        // delivered to the insets listener below, so the page can scroll the
        // focused field above the keyboard. Before API 30 the IME inset is only
        // delivered with adjustResize, so those devices keep it.
        getWindow().setSoftInputMode(android.os.Build.VERSION.SDK_INT >= 30
                ? android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
                : android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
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
            // KEYBOARD: only measured here and published as --keyboard-height.
            // Nothing is resized or moved for it (see applyImeInset), so the
            // bottom bar and every 100dvh layout keep their size and place.
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime()) && ime.bottom > 0;
            if (imeVisible) imeInsetsSeen = true;
            lastImeBottom = imeVisible ? ime.bottom : 0;
            applyImeInset();
            injectSafeAreaCss();
            applyBarsTone();
            // The WebView already sits below the status bar: it must not see a
            // top inset as well, or env(safe-area-inset-top) would add it twice.
            boolean clearTop = !edgeToEdgePage && lastInsetTop > 0;
            if (!imeVisible && !clearTop) return insets;
            try {
                WindowInsetsCompat.Builder out = new WindowInsetsCompat.Builder(insets);
                // The WebView is already shrunk: nothing below the decor may lift
                // the page for the keyboard a second time.
                if (imeVisible) out.setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE);
                if (clearTop) {
                    for (int type : new int[]{ WindowInsetsCompat.Type.statusBars(),
                            WindowInsetsCompat.Type.captionBar(), WindowInsetsCompat.Type.displayCutout() }) {
                        try {
                            Insets in = insets.getInsets(type);
                            out.setInsets(type, Insets.of(in.left, 0, in.right, in.bottom));
                        } catch (Throwable ignored) { /* type not settable on this API level */ }
                    }
                }
                // Chromium derives env(safe-area-inset-top) from the cutout as well:
                // the WebView is already below it, so it must not see it again.
                if (clearTop) try { out.setDisplayCutout(null); } catch (Throwable ignored) { /* older androidx */ }
                return out.build();
            } catch (Throwable ignored) {
                return insets;
            }
        });
        ViewCompat.requestApplyInsets(decor);
        applyTopStrip();

        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public void onPageCommitVisible(WebView view, String url) {
                injectTopChrome(view);
            }

            @Override
            public void onPageLoaded(WebView webView) {
                applyImeInset();
                injectSafeAreaCss();
                injectTopChrome(webView);
            }
        });
    }

    // F11: crash log lives in internal storage (not external files, which
    // other apps with storage access and the user can read), is capped with
    // simple rotation, and exception text is redacted before it lands:
    // messages can carry URLs (with tokens) and private file paths.
    private static final long CRASH_LOG_MAX_BYTES = 256L * 1024L;

    static String redactCrashText(String text) {
        if (text == null) return "";
        String out = text.replaceAll("https?://\\S+", "<url>");
        out = out.replaceAll("/data/\\S+", "<path>");
        out = out.replaceAll("/storage/\\S+", "<path>");
        out = out.replaceAll("(?i)(api[_-]?key|token|secret|password|authorization)\\s*[:=]\\s*\\S+", "$1=<redacted>");
        return out;
    }

    // Capture any uncaught exception in the app process to a durable file + Logcat so a
    // background/foreground crash (e.g. a widget provider render or the floating service)
    // can be inspected even though the app "just closes". We write first, then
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
                    String stack = redactCrashText(android.util.Log.getStackTraceString(throwable));
                    sb.append(stack).append(nl).append(nl);
                    java.io.File dir = getFilesDir();
                    if (dir != null) {
                        java.io.File f = new java.io.File(dir, "nk_crash.log");
                        if (f.length() > CRASH_LOG_MAX_BYTES) {
                            java.io.File old = new java.io.File(dir, "nk_crash.log.1");
                            if (old.exists()) old.delete();
                            f.renameTo(old);
                        }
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
        // The font size may have changed in system Settings while we were away.
        try {
            WebView wv = getBridge() != null ? getBridge().getWebView() : null;
            if (wv != null) applyTextZoom(wv);
        } catch (Throwable ignored) {}
        applyBlendWindow(); // re-apply if the theme/system reset bar colors
        applyBarsTone();    // and keep the icon tone the page asked for
        // Coming back from another app: forget any size or inset remembered
        // from before and measure everything again, so nothing stale survives.
        appliedImeHeight = -1;
        applyImeInset();
        ViewCompat.requestApplyInsets(getWindow().getDecorView());
        injectSafeAreaCss();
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
    // The user's system font size is honoured, within bounds: text zoom follows
    // Configuration.fontScale, capped to 85–130 so the fixed-px bottom bar and
    // the apps' layouts survive the largest accessibility sizes. (The bar's own
    // sizes are px in shell/nav.css, so only text grows, never the bar.)
    // fontScale is not in the manifest's configChanges, so changing it recreates
    // the activity and this runs again; onResume re-applies it for safety.
    private void applyTextZoom(WebView wv) {
        try {
            float fontScale = getResources().getConfiguration().fontScale;
            int zoom = Math.max(85, Math.min(130, Math.round(fontScale * 100f)));
            wv.getSettings().setTextZoom(zoom);
        } catch (Throwable ignored) {}
    }

    private void installImmersiveJsBridge() {
        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv == null) return;
        applyTextZoom(wv);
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

            // Sent by shell/theme-boot.js while the page is still parsing, so the
            // WebView is placed before the first frame is drawn.
            @JavascriptInterface
            public void setEdgeToEdge(final boolean edge) {
                runOnUiThread(() -> applyPageTopMode(edge));
            }

            // Sent by TOP_CHROME_JS on every page: whether it opted in to drawing
            // under the status bar, and the 0xRRGGBB colour at its top edge.
            @JavascriptInterface
            public void setTopChrome(final boolean edge, final int rgb) {
                runOnUiThread(() -> {
                    topStripColor = 0xFF000000 | (rgb & 0xFFFFFF);
                    applyTopStrip();
                    applyPageTopMode(edge);
                    applyBarsTone();
                });
            }
        }, "NativeKitImmersive");
        installProJsBridge(wv);
    }

    /**
     * The three things a WebView cannot do on its own: ask for the microphone, run a
     * report whether a fingerprint check is possible, and hand a file to another app.
     * One interface, so the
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

            // F7: no biometric-confirm interface here. The old one ignored its id,
            // answered through one global page callback and showed
            // caller-written prompt text; it had no caller. Approvals use the
            // custom-native plugin's per-call verifyBiometric instead.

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
        // Under the WebView's top margin the status bar sits on the painted strip,
        // so its icons follow the strip colour; on an edge-to-edge page they
        // follow the page tone the shell measured, as before.
        controller.setAppearanceLightStatusBars(edgeToEdgePage ? lightSystemBarIcons : isLightColor(topStripColor));
        controller.setAppearanceLightNavigationBars(lightSystemBarIcons);
    }

    private static boolean isLightColor(int color) {
        double r = Color.red(color) / 255.0, g = Color.green(color) / 255.0, b = Color.blue(color) / 255.0;
        r = r <= 0.03928 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
        g = g <= 0.03928 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
        b = b <= 0.03928 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45;
    }

    /** The strip above the WebView (and behind the keyboard) shows the parent. */
    private void applyTopStrip() {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null || !(webView.getParent() instanceof View)) return;
        ((View) webView.getParent()).setBackgroundColor(topStripColor);
    }

    private void applyPageTopMode(boolean edge) {
        if (edge == edgeToEdgePage) return;
        edgeToEdgePage = edge;
        applyImeInset();
        injectSafeAreaCss();
        applyBarsTone();
        // Re-dispatch so the insets the WebView sees match the new placement.
        ViewCompat.requestApplyInsets(getWindow().getDecorView());
    }

    /**
     * Runs on every page the WebView shows, shell or not (a new .html file, an
     * installed app): reports the top colour and the opt-in, keeps reporting
     * when the theme or the page changes, and scrolls the focused field into
     * view when the keyboard opens. Installs itself once per document.
     */
    private static final String TOP_CHROME_JS =
            "(function(){try{var w=window,d=document,b=w.NativeKitImmersive;if(!b||!b.setTopChrome)return;if(w.__nkTopChrome){w.__nkTopChrome();return;}"
            + "var cv=d.createElement('canvas');cv.width=1;cv.height=1;"
            + "var cx=cv.getContext('2d',{willReadFrequently:true});"
            + "function rgba(c){if(!c||!cx)return null;cx.clearRect(0,0,1,1);cx.fillStyle='rgba(0,0,0,0)';cx.fillStyle=c;cx.fillRect(0,0,1,1);return cx.getImageData(0,0,1,1).data;}"
            + "function bgOf(el){while(el&&el.nodeType===1){var p=rgba(getComputedStyle(el).backgroundColor);if(p&&p[3]>200)return p;el=el.parentElement;}return null;}"
            + "function edge(){var m=d.querySelector('meta[name=\"nk-edge-to-edge\"]');return !!m&&!/^(off|false|no|0)$/i.test((m.getAttribute('content')||'').trim());}"
            + "function themeColor(){var ms=d.querySelectorAll('meta[name=\"theme-color\"]');for(var i=0;i<ms.length;i++){var md=ms[i].getAttribute('media');if(!md||w.matchMedia(md).matches){var p=rgba(ms[i].getAttribute('content'));if(p&&p[3]>200)return p;}}return null;}"
            + "function topColor(){var x=Math.max(1,Math.floor(w.innerWidth/2));"
            + "var el=d.elementFromPoint?d.elementFromPoint(x,1):null;"
            + "var p=bgOf(el)||bgOf(d.body)||bgOf(d.documentElement)||themeColor();if(!p){var dark=w.matchMedia&&w.matchMedia('(prefers-color-scheme: dark)').matches;p=dark?[0,0,0]:[255,255,255];}return (p[0]<<16)|(p[1]<<8)|p[2];}"
            + "var last='';"
            + "function report(){var e=edge(),c=topColor(),k=e+':'+c;if(k===last)return;last=k;b.setTopChrome(e,c);}"
            + "var t=0;"
            + "function soon(){if(t)return;t=setTimeout(function(){t=0;report();},200);}w.__nkTopChrome=function(){last='';report();};report();"
            + "var kb=false;"
            + "function onKeyboard(){var open=d.documentElement.classList.contains('nk-keyboard');if(open&&!kb){var a=d.activeElement;if(a&&(a.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))){setTimeout(function(){try{a.scrollIntoView({block:'nearest',inline:'nearest'});}catch(e){}},80);}}kb=open;}"
            + "if(w.MutationObserver){new MutationObserver(function(){onKeyboard();soon();}).observe(d.documentElement,{attributes:true,childList:true,subtree:true,attributeFilter:['class','style','data-theme','data-mode','hidden','open']});}"
            + "['resize','scroll','pageshow','transitionend'].forEach(function(n){w.addEventListener(n,soon,{passive:true,capture:true});});d.addEventListener('visibilitychange',soon);try{w.matchMedia('(prefers-color-scheme: dark)').addEventListener('change',soon);}catch(e){}}catch(e){}})();";

    private void injectTopChrome(WebView webView) {
        if (webView == null) return;
        try { webView.evaluateJavascript(TOP_CHROME_JS, null); } catch (Throwable ignored) {}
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

    /** The WebView's top margin: the status bar, unless the page draws under it. */
    private int currentTopMargin() {
        return edgeToEdgePage ? 0 : Math.max(0, lastInsetTop);
    }

    /** The keyboard's bottom inset in px from the one source this device uses. */
    private int currentImeBottom() {
        return imeInsetsSeen ? lastImeBottom : fallbackImeBottom;
    }

    /**
     * The keyboard never changes the WebView's size. It always fills its parent
     * (below the status bar strip): the bottom bar and 100dvh layouts therefore
     * stay exactly where they are after an app switch or a keyboard open/close,
     * and the keyboard just covers the bottom of the page like in a browser.
     * Only the keyboard's height is kept, for the page to scroll fields into view.
     */
    private void applyImeInset() {
        WebView webView = getBridge() == null ? null : getBridge().getWebView();
        if (webView == null) return;
        android.view.ViewGroup.LayoutParams params = webView.getLayoutParams();
        if (params == null) return;

        int topMargin = currentTopMargin();
        int imeBottom = Math.max(0, currentImeBottom());
        // Full height the keyboard covers, from the bottom edge of the screen:
        // the WebView ends at the screen's bottom edge, so this is what the page needs.
        lastKeyboardHeight = imeBottom;
        int height = android.view.ViewGroup.LayoutParams.MATCH_PARENT;
        if (appliedImeHeight == height && appliedTopMargin == topMargin
                && params.height == height) return;
        appliedImeHeight = height;
        appliedTopMargin = topMargin;
        if (params instanceof ViewGroup.MarginLayoutParams) {
            ((ViewGroup.MarginLayoutParams) params).topMargin = topMargin;
        }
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
        // Below-the-status-bar pages (the default) have no top inset left to
        // clear; only a page that opted in to edge-to-edge gets the real one.
        int top = edgeToEdgePage ? Math.round(lastInsetTop / density) : 0;
        int right = Math.round(lastInsetRight / density);
        boolean keyboardOpen = currentImeBottom() > 0;
        // The bottom inset never changes with the keyboard: the bar keeps its
        // exact height, the keyboard just covers it.
        int bottom = Math.round(lastInsetBottom / density);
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
