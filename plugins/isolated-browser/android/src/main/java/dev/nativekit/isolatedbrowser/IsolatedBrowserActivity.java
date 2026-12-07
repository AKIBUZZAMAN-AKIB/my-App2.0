package dev.nativekit.isolatedbrowser;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ClipData;
import android.content.ServiceConnection;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.RemoteException;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SafeBrowsingResponse;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.Profile;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import androidx.webkit.WebViewRenderProcess;
import androidx.webkit.WebViewRenderProcessClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * Mini-app shell. Runs in ONE per-app process slot (:nativekit_app0..3, see
 * MiniAppProcessSlots); each slot is its own manifest-declared subclass below so it
 * gets its own Linux process, its own WebView data directory and its own Chromium
 * renderer. It holds no trusted UI: permission prompts and the control panel are
 * drawn by MiniAppTrustedUiActivity in the host process. The only channel to the
 * host is the per-session Messenger the host put into this launch intent, and that
 * channel has no message that grants, revokes or answers a permission.
 */
public class IsolatedBrowserActivity extends Activity {
    public static final class Slot0 extends IsolatedBrowserActivity { @Override int processSlot() { return 0; } }
    public static final class Slot1 extends IsolatedBrowserActivity { @Override int processSlot() { return 1; } }
    public static final class Slot2 extends IsolatedBrowserActivity { @Override int processSlot() { return 2; } }
    public static final class Slot3 extends IsolatedBrowserActivity { @Override int processSlot() { return 3; } }
    public static final class Slot4 extends IsolatedBrowserActivity { @Override int processSlot() { return 4; } }
    public static final class Slot5 extends IsolatedBrowserActivity { @Override int processSlot() { return 5; } }

    /** The process slot this class is declared in. The base class is not declared and never launches. */
    int processSlot() { return -1; }

    /**
     * The one app id this slot process belongs to, fixed by the first launch. Its
     * WebView data directory suffix is derived from it, and WebView allows the suffix
     * to be set only once per process, so a launch for any other app id is refused
     * (the host always kills and reaps the process before giving the slot to another app).
     */
    private static String processAppId;

    /** Binds this process to appId before WebView starts; false when it already belongs to another app. */
    static synchronized boolean bindProcessToApp(String appId) {
        if (appId == null || appId.isEmpty()) return false;
        if (processAppId != null) return processAppId.equals(appId);
        try { WebView.setDataDirectorySuffix(MiniAppDataDirectories.suffixFor(appId)); }
        catch (IllegalStateException alreadyStarted) {
            // WebView already started in this process without a binding: its data
            // directory is unknown, so fail closed.
            return false;
        }
        processAppId = appId;
        return true;
    }

    static synchronized boolean processBelongsTo(String appId) {
        return processAppId != null && processAppId.equals(appId);
    }

    static final String EXTRA_CHANNEL = "dev.nativekit.isolatedbrowser.channel";
    static final String EXTRA_SLOT = "dev.nativekit.isolatedbrowser.slot";
    static final String EXTRA_SESSION_ID = "sessionId";
    static final String EXTRA_TOKEN = "token";
    static final String EXTRA_RENDERER_TOKEN = "rendererToken";
    static final String EXTRA_APP_ID = "appId";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_INTEGRITY = "integrity";
    static final String EXTRA_ENTRY = "entry";
    /** Optional "?a=b" the entry page opens with (Web Share Target GET params, item 16). */
    static final String EXTRA_START_QUERY = "startQuery";
    static final String EXTRA_BOOTSTRAP = "bootstrap";
    static final String EXTRA_ALLOWED_HOSTS = "allowedHosts";
    static final String EXTRA_BLOCKED_HOSTS = "blockedHosts";
    static final String EXTRA_ALLOW_DIRECT_NETWORK = "allowDirectNetwork";
    static final String EXTRA_HANG_DELAY = "hangTerminationDelayMs";
    static final String EXTRA_NETWORK_MODE = "networkMode";
    static final String EXTRA_COLOR_SCHEME = "colorScheme";
    static final String EXTRA_MEDIA_AUTOPLAY = "mediaAutoplay";
    static final String EXTRA_PROXY_READ_ACCESS = "proxyReadAccess";
    /** Opt-in cross-origin isolation (docs/MINI-APP-WEB-RUNTIME.md). Off: no COOP, no COEP. */
    static final String EXTRA_CROSS_ORIGIN_ISOLATED = "crossOriginIsolated";
    /**
     * COOP for an app that opted in. Only "same-origin" (with COEP) makes a document
     * crossOriginIsolated in the HTML spec and in Chromium; "same-origin-allow-popups" does not,
     * so it is never sent together with COEP (see the doc's "Popup login" section).
     */
    static final String OPENER_POLICY_ISOLATED = "same-origin";
    /** First WebView (Chromium) major this host trusts for COEP: credentialless. Older ones get require-corp. */
    static final int COEP_CREDENTIALLESS_MIN_CHROMIUM = 110;
    private static final String MODE_SANDBOXED = "sandboxed";
    private static final String MODE_HOSTS = "hosts";
    private static final String MODE_FULL = "full";

    private static final int MAX_RESPONSE_TRANSFERS = 8;
    private static final String RPC_CHANNEL = "nativekit-app-browser-v1";
    private static final Pattern ALLOWED_HOST_RULE = Pattern.compile("^(?:\\*\\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*(?::(?:[1-9][0-9]{0,4}))?$");

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Message> pendingMessages = new ArrayList<>();
    private final OrderedChunkAccumulator incomingResponses = new OrderedChunkAccumulator(
        IsolatedBrowserBrokerService.MAX_IPC_CHUNK_CHARS,
        IsolatedBrowserBrokerService.MAX_MESSAGE_CHARS,
        32,
        MAX_RESPONSE_TRANSFERS,
        0,
        30_000L
    );
    private Messenger broker;
    private Messenger channel;
    private Messenger incoming;
    private boolean bound;
    private WebView webView;
    private MiniAppSlotControls slotControls;
    private FrameLayout content;
    // PageAgent host (null when disabled/unsupported): the in-page agent runs in
    // EVERY mini app; its LLM calls are relayed natively so the mini app's
    // network sandbox and CSP stay fully intact.
    private PageAgentHost pageAgent;
    // Loading cover shown until the WebView commits its first visible frame; the
    // shell background (not white) shows through any launch/swap gap.
    private FrameLayout cover;
    private TextView shellTitle;
    private boolean shellBuilt;
    // System theme (light/dark + Material You on Android 12+) for the shell chrome.
    private BrowserTheme theme;
    private LinearLayout shellRoot;
    private LinearLayout shellToolbar;
    private View shellDivider;
    private android.widget.ImageButton infoButton;
    private TextView closeButton;
    private boolean revealed;
    private JavaScriptReplyProxy replyProxy;
    private String sessionId;
    private String token;
    private String rendererToken;
    private String appId;
    private String origin;
    private String originHost;
    private String startUrl;
    private String entry;
    private File packageRoot;
    private Set<String> allowedHosts = Collections.emptySet();
    /** Sites the user blocked for this app: refused in every network mode (subdomains too). */
    private Set<String> blockedHosts = Collections.emptySet();
    private boolean allowDirectNetwork;
    private String networkMode = MODE_SANDBOXED;
    /** Host proxy for external GET subresources (item 22); null in sandboxed mode. */
    private volatile ExternalResourceProxy proxy;
    /**
     * The activity whose app bundle answers service-worker requests (item 20). The
     * ServiceWorkerController is per process / per profile, and a slot process runs one app id
     * for its whole life, so the newest activity of the slot owns it.
     */
    private static volatile IsolatedBrowserActivity serviceWorkerOwner;
    private boolean mediaAutoplay;
    /** The user's per-app switch "allow reading data from external sites" (default on). */
    private boolean proxyReadAccess = true;
    /** True only when the app (manifest) or the user opted in to cross-origin isolation. */
    private boolean crossOriginIsolated;
    /** COEP value sent when isolated: "credentialless" or "require-corp"; null when not isolated. */
    private String embedderPolicy;
    /** OAuth / login popup (window.open with a user gesture), shown over the app; null when none. */
    private WebView popupView;
    private View popupFrame;
    private TextView popupTitle;
    private long hangTerminationDelayMs;
    private int networkRequests;
    private final Map<String, Integer> networkHosts = new HashMap<>();
    private int proxiedRequests;
    private final Map<String, Integer> proxiedHosts = new HashMap<>();
    private Runnable pendingTermination;
    /**
     * Web permission asks waiting for the HOST's answer (MSG_WEB_PERMISSION_DECISION). This
     * process never decides them: it sends the resource kinds, the host prompts and persists
     * the decision, and the answer is applied to the WebView request as-is.
     */
    private final Map<String, WebAsk> webAsks = new HashMap<>();
    private ValueCallback<Uri[]> fileChooserCallback;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private static final int REQUEST_FILE_CHOOSER = 0x4643;
    /** Upper bound for a host answer: the host prompt times out first (90 s) and denies. */
    private static final long WEB_ASK_TIMEOUT_MS = 150_000L;

    private final ServiceConnection connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder service) {
            // The service binder is liveness-only; traffic goes over the per-session
            // channel the host bound to this app id and put into the launch intent.
            broker = channel;
            bound = broker != null;
            if (!bound) { showFailure(LOST_HOST_MESSAGE, "Host broker channel is missing", false); return; }
            sendRegistration();
            for (Message pending : new ArrayList<>(pendingMessages)) sendMessage(pending);
            pendingMessages.clear();
            createWebView();
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            bound = false;
            broker = null;
            showFailure(LOST_HOST_MESSAGE, "Host broker connection was lost", false);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (Build.VERSION.SDK_INT < 28) {
            finish();
            return;
        }
        int slot = processSlot();
        if (slot < 0 || slot >= MiniAppProcessSlots.SLOT_COUNT) {
            finish();
            return;
        }
        // One WebView data directory per app id, set before WebView starts in this
        // process: cookies, storage, IndexedDB, cache and service workers of this app
        // live only there, whatever slot the host picked, and the next app in this slot
        // (a new process) never opens them. A process bound to another app id refuses.
        if (!bindProcessToApp(getIntent() == null ? null : getIntent().getStringExtra(EXTRA_APP_ID))) {
            finish();
            return;
        }
        theme = BrowserTheme.system(this);
        getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(theme.ground));
        incoming = new Messenger(new Handler(Looper.getMainLooper(), message -> {
            Bundle data = message.getData();
            String target = data.getString("sessionId", "");
            String targetRenderer = data.getString("rendererToken", "");
            if (!safeEquals(sessionId, target) || !constantTimeEquals(rendererToken, targetRenderer)) return true;
            if (message.what == IsolatedBrowserBrokerService.MSG_RESPONSE_CHUNK) {
                acceptResponseChunk(data);
            } else if (message.what == IsolatedBrowserBrokerService.MSG_EVAL_REQUEST) {
                handleEvalRequest(data);
            } else if (message.what == IsolatedBrowserBrokerService.MSG_SLOT_CONTROL) {
                handleSlotControl(data);
            } else if (message.what == IsolatedBrowserBrokerService.MSG_WEB_PERMISSION_DECISION) {
                ArrayList<String> granted = data.getStringArrayList("granted");
                settleWebAsk(data.getString("askId", ""), granted == null ? Collections.<String>emptyList() : granted);
            } else if (message.what == IsolatedBrowserBrokerService.MSG_CLOSE) {
                closeMiniApp();
            }
            return true;
        }));
        initializeFromIntent(getIntent());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        sendStatus("closed", "replaced by another isolated app session");
        destroyWebView(false);
        incomingResponses.clear();
        if (bound) unbindService(connection);
        bound = false;
        broker = null;
        channel = null;
        initializeFromIntent(intent);
    }

    // FULLSCREEN IMMERSIVE: if the mini-app enters HTML5 fullscreen (video etc.),
    // hide the system bars so the phone nav buttons never float on top of the
    // page's own controls. Swipe reveals them translucently (standard UX).
    private boolean decorWatcherArmed = false;
    private View fullscreenView = null;

    private void installImmersiveWatcher() {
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
                    applySystemBars(getIntent().getStringExtra(EXTRA_COLOR_SCHEME));
                }
            }
        });
        decorView.post(() -> decorWatcherArmed = true);
    }

    private boolean isTrueFullscreenOverlay(View child) {
        if (child.getVisibility() != View.VISIBLE) return false;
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

    private void applyImmersive(boolean active) {
        WindowInsetsControllerCompat ic = new WindowInsetsControllerCompat(getWindow(), getWindow().getDecorView());
        if (active) {
            ic.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            ic.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            ic.show(WindowInsetsCompat.Type.systemBars());
        }
    }

    // BLEND MODE: transparent bars + icon contrast from the app's colorScheme.
    // The mini-app's page colors flow under the bars instead of a fixed strip.
    private void applySystemBars(String scheme) {
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        WindowInsetsControllerCompat ic = new WindowInsetsControllerCompat(window, window.getDecorView());
        boolean lightPage = "light".equals(scheme);
        // The status bar sits over the system-themed toolbar, so its icons follow
        // the system theme; the navigation bar sits over the page, so it follows
        // the app's declared colorScheme.
        ic.setAppearanceLightStatusBars(theme == null ? lightPage : !theme.dark);
        ic.setAppearanceLightNavigationBars(lightPage);
    }

    private void initializeFromIntent(Intent intent) {
        applySystemBars(intent.getStringExtra(EXTRA_COLOR_SCHEME));
        if (!decorWatcherArmed) installImmersiveWatcher();
        try {
            sessionId = required(intent, EXTRA_SESSION_ID);
            token = required(intent, EXTRA_TOKEN);
            rendererToken = required(intent, EXTRA_RENDERER_TOKEN);
            appId = required(intent, EXTRA_APP_ID);
            // The host chose this slot for this app id; a launch meant for another
            // slot class, another app's process, or without the host's channel is refused.
            if (intent.getIntExtra(EXTRA_SLOT, -1) != processSlot()) throw new IllegalStateException("Mini-app launched in the wrong process slot");
            // One app id per process for the process's whole life (its data directory).
            if (!processBelongsTo(appId)) throw new IllegalStateException("Mini-app launched in a process that belongs to another app");
            channel = intent.getParcelableExtra(EXTRA_CHANNEL);
            if (channel == null) throw new IllegalStateException("Host broker channel is missing");
            String title = required(intent, EXTRA_TITLE);
            String integrity = required(intent, EXTRA_INTEGRITY);
            entry = IsolatedAppStore.validatePath(required(intent, EXTRA_ENTRY));
            packageRoot = IsolatedAppStore.committedDirectory(this, appId, integrity);
            if (!packageRoot.isDirectory() || !IsolatedAppStore.resolveInside(packageRoot, entry).isFile()) throw new IllegalStateException("Staged package is missing");
            originHost = IsolatedAppStore.originHost(appId);
            origin = "https://" + originHost;
            startUrl = origin + "/" + entry + validStartQuery(intent.getStringExtra(EXTRA_START_QUERY));
            allowDirectNetwork = intent.getBooleanExtra(EXTRA_ALLOW_DIRECT_NETWORK, false);
            {
                String mode = intent.getStringExtra(EXTRA_NETWORK_MODE);
                if (MODE_FULL.equals(mode) || MODE_HOSTS.equals(mode) || MODE_SANDBOXED.equals(mode)) networkMode = mode;
                else networkMode = allowDirectNetwork ? MODE_HOSTS : MODE_SANDBOXED;
                // Owner policy always wins over the bundle's global direct-network flag.
                if (!allowDirectNetwork && !MODE_FULL.equals(networkMode)) networkMode = MODE_SANDBOXED;
            }
            mediaAutoplay = intent.getBooleanExtra(EXTRA_MEDIA_AUTOPLAY, false);
            proxyReadAccess = intent.getBooleanExtra(EXTRA_PROXY_READ_ACCESS, true);
            crossOriginIsolated = intent.getBooleanExtra(EXTRA_CROSS_ORIGIN_ISOLATED, false);
            embedderPolicy = crossOriginIsolated ? chooseEmbedderPolicy() : null;
            hangTerminationDelayMs = Math.max(1_000L, Math.min(30_000L, intent.getLongExtra(EXTRA_HANG_DELAY, 4_000L)));
            String[] hosts = intent.getStringArrayExtra(EXTRA_ALLOWED_HOSTS);
            Set<String> parsedHosts = new HashSet<>();
            if (hosts != null) {
                for (String host : hosts) parsedHosts.add(validateAllowedHost(host));
            }
            allowedHosts = Collections.unmodifiableSet(parsedHosts);
            String[] blocked = intent.getStringArrayExtra(EXTRA_BLOCKED_HOSTS);
            Set<String> parsedBlocked = new HashSet<>();
            if (blocked != null) {
                for (String host : blocked) {
                    String rule = validateAllowedHost(host);
                    int colon = rule.lastIndexOf(':');
                    if (colon > 0) rule = rule.substring(0, colon);
                    if (rule.startsWith("*.")) rule = rule.substring(2);
                    parsedBlocked.add(rule);
                }
            }
            blockedHosts = Collections.unmodifiableSet(parsedBlocked);
            buildShell(title);
            // Create + start loading the WebView immediately instead of waiting for
            // the broker bind round-trip: status messages queue in pendingMessages
            // until the connection lands, so ordering is preserved while one serial
            // IPC hop disappears from the perceived launch path.
            createWebView();
            Intent brokerIntent = new Intent(this, IsolatedBrowserBrokerService.class);
            if (!bindService(brokerIntent, connection, Context.BIND_AUTO_CREATE)) throw new IllegalStateException("Could not bind isolated browser broker");
        } catch (Exception error) {
            buildShell("Mini app");
            showFailure("This app couldn't be opened. Close it and try again; reinstall it if this keeps happening.", error.getMessage() == null ? "Invalid isolated app launch" : error.getMessage(), false);
        }
    }

    private static String required(Intent intent, String key) {
        String value = intent.getStringExtra(key);
        if (value == null || value.isEmpty()) throw new IllegalArgumentException("Missing " + key);
        return value;
    }

    private void buildShell(String title) {
        if (shellBuilt) {
            // Session swap (onNewIntent): reuse the existing shell so setContentView
            // never flashes the window background mid-swap. Only the title and the
            // content area (cleared + re-covered by createWebView) change.
            if (shellTitle != null) shellTitle.setText(title);
            return;
        }
        if (theme == null) theme = BrowserTheme.system(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        shellRoot = root;

        // Material 3 top app bar (64dp): title, app-info icon button, tonal Close.
        // Every control has an explicit shape+ripple background; the old plain
        // android.widget.Button fell back to the theme's default inset/shadowed
        // drawable, which on the hard-coded #07111F bar read as a black border.
        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(16), 0, dp(12), 0);
        shellToolbar = toolbar;
        TextView heading = new TextView(this);
        heading.setText(title);
        heading.setTextSize(android.util.TypedValue.COMPLEX_UNIT_SP, 18);
        heading.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL));
        heading.setSingleLine(true);
        heading.setEllipsize(android.text.TextUtils.TruncateAt.END);
        heading.setGravity(Gravity.CENTER_VERTICAL);
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        shellTitle = heading;
        toolbar.addView(heading, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1));
        infoButton = MiniAppUi.iconButton(this, theme, R.drawable.nk_ic_info, "App info and permissions");
        infoButton.setOnClickListener(view -> requestTrustedPanel());
        LinearLayout.LayoutParams infoParams = new LinearLayout.LayoutParams(dp(48), dp(48));
        infoParams.rightMargin = dp(4);
        toolbar.addView(infoButton, infoParams);
        closeButton = MiniAppUi.tonalButton(this, theme, "Close");
        closeButton.setContentDescription("Close mini app");
        closeButton.setOnClickListener(view -> closeMiniApp());
        // 40dp visual height inside a 48dp touch target (toolbar row is 64dp).
        toolbar.addView(closeButton, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40)));
        root.addView(toolbar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(64)));
        shellDivider = new View(this);
        shellDivider.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        root.addView(shellDivider, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(1) / 2)));

        content = new FrameLayout(this);
        // Shell ground (matches the window background): every state the user can
        // see before the first paint is the system surface colour, never a flash.
        root.addView(content, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(root);
        shellBuilt = true;
        applyShellTheme();
        ImeInsetsHelper.apply(root);
    }

    // Dark branded loading cover with a spinner, layered ON TOP of the WebView.
    // The WebView beneath stays INVISIBLE until its first committed frame, so the
    // pre-paint white surface can never reach the screen.
    private void installCover() {
        FrameLayout layout = new FrameLayout(this);
        layout.setBackgroundColor(theme == null ? Color.rgb(18, 20, 24) : theme.ground);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        ProgressBar spinner = new ProgressBar(this);
        if (theme != null) spinner.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(theme.accent));
        box.addView(spinner, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        TextView label = new TextView(this);
        label.setText("Loading app…");
        label.setTextColor(theme == null ? Color.rgb(148, 163, 184) : theme.muted);
        label.setTextSize(14);
        label.setPadding(0, dp(14), 0, 0);
        box.addView(label, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        layout.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        cover = layout;
        if (content != null) {
            content.addView(layout, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
    }

    // Reveal the WebView only after it committed a visible frame (or finished
    // loading, as a fallback): a short fade hides the last seams.
    private void reveal() {
        if (revealed || isFinishing()) return;
        revealed = true;
        WebView view = webView;
        FrameLayout loadingCover = cover;
        if (view == null) { removeCover(loadingCover); return; }
        try {
            view.setAlpha(0f);
            view.setVisibility(View.VISIBLE);
            view.animate().alpha(1f).setDuration(150).start();
        } catch (Throwable ignored) {}
        removeCover(loadingCover);
    }

    private void removeCover(FrameLayout loadingCover) {
        if (loadingCover == null) return;
        if (cover == loadingCover) cover = null;
        if (loadingCover.getParent() != content) return;
        try {
            loadingCover.animate().alpha(0f).setDuration(150).withEndAction(() -> {
                if (loadingCover.getParent() == content) content.removeView(loadingCover);
            }).start();
        } catch (Throwable ignored) {}
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void createWebView() {
        if (isFinishing() || webView != null) return;
        revealed = false;
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            sendStatus("unsupported", "Android System WebView lacks document-start messaging support");
            showFailure("This app needs a newer Android System WebView. Update it from the Play Store, then open the app again.", "WebView lacks WEB_MESSAGE_LISTENER / DOCUMENT_START_SCRIPT", false);
            return;
        }
        webView = new WebView(this);
        // setProfile must come before any other call on the WebView (androidx.webkit contract).
        boolean profilePartition = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE);
        if (profilePartition) {
            try { WebViewCompat.setProfile(webView, IsolatedAppStore.profileName(appId)); }
            catch (Exception error) {
                profilePartition = false;
                sendStatus("partitionFallback", "per-app WebView profile unavailable; using isolated virtual origin");
            }
        }
        webView.addJavascriptInterface(new Object() {
            @android.webkit.JavascriptInterface
            public void setFullscreen(final boolean on) {
                runOnUiThread(() -> applyImmersive(on));
            }
        }, "NativeKitImmersive");
        content.removeAllViews();
        content.addView(webView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // Pre-paint surface color: the WebView stays INVISIBLE under the loading
        // cover until its first committed frame, and this dark ground prevents
        // any sub-frame white from ever escaping during the swap.
        webView.setBackgroundColor(theme == null ? Color.rgb(18, 20, 24) : theme.ground);
        webView.setVisibility(View.INVISIBLE);
        webView.setAlpha(0f);
        // IMPORTANT while this activity is visible, waived as soon as it is not:
        // when the user leaves, the isolated renderer yields its memory instead of
        // pressuring the (kill-protected) host process.
        if (Build.VERSION.SDK_INT >= 26) {
            try { webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true); }
            catch (Throwable ignored) {}
        }
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        // Popups only with a user gesture (the browser's popup blocker), and only when the app
        // may reach the network at all: an OAuth / login window.open() opens in a popup WebView
        // that keeps window.opener (GatedChromeClient.onCreateWindow).
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(popupsAllowed());
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(!mediaAutoplay);
        // navigator.geolocation is answered by GatedChromeClient through the host, never here.
        settings.setGeolocationEnabled(true);
        if (Build.VERSION.SDK_INT >= 26) settings.setSafeBrowsingEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        WebView.setWebContentsDebuggingEnabled(false);
        webView.setWebChromeClient(new GatedChromeClient());
        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> startDownload(url));
        if (networkAllowsProxy()) {
            ExternalResourceProxy created = new ExternalResourceProxy(origin, this::hostBlocked, this::hostAllowed, MODE_HOSTS.equals(networkMode));
            created.setOpenCors(proxyReadAccess);
            // An HTTP cache for proxied loads, one per app (no cookies are ever sent, so a cached
            // answer never carries another identity).
            ExternalResourceProxy.installCache(new File(getCacheDir(), "proxy-http/" + MiniAppDataDirectories.suffixFor(appId)));
            proxy = created;
        }
        webView.setWebViewClient(new GuardedClient());
        boolean serviceWorkersRouted = installServiceWorkerClient(profilePartition);

        Set<String> origins = Collections.singleton(origin);
        WebViewCompat.addWebMessageListener(webView, "NativeKitIsolatedTransport", origins, this::onPageMessage);
        // What the host really sent, for NativeKit.webRuntime.capabilities().crossOriginIsolation.
        if (crossOriginIsolated && embedderPolicy != null) WebViewCompat.addDocumentStartJavaScript(webView, isolationInfoScript(), origins);
        WebViewCompat.addDocumentStartJavaScript(webView, required(getIntent(), EXTRA_BOOTSTRAP), origins);
        // WebRTC (ICE/STUN/TURN) leaves the WebView without passing shouldInterceptRequest or the
        // CSP, so a sandboxed / hosts-only app could still reach any server through it. Remove
        // the WebRTC constructors in every frame of those apps (data:/blob: frames included).
        if (!MODE_FULL.equals(networkMode)) WebViewCompat.addDocumentStartJavaScript(webView, WEBRTC_LOCKDOWN, Collections.singleton("*"));
        // WebSockets do not pass shouldInterceptRequest either: refuse the user's blocked sites there.
        if (!blockedHosts.isEmpty()) WebViewCompat.addDocumentStartJavaScript(webView, websocketBlockScript(), Collections.singleton("*"));
        // Without the routed ServiceWorkerClient, sw.js and its fetches would leave the app bundle
        // and the host policy: refuse registration instead.
        if (!serviceWorkersRouted) WebViewCompat.addDocumentStartJavaScript(webView, SERVICE_WORKER_UNAVAILABLE, origins);
        installRendererWatchdog();
        sendStatus("partitionReady", profilePartition ? "per-app Android WebView profile" : "per-app virtual origin; third-party cookies disabled");
        sendStatus("loading", startUrl);
        installCover();
        // In-page agent for mini apps too ("sob jaigai jeno kaj kore"). The relay
        // is a WebView message channel, NOT page networking, so the sandboxed
        // network mode and the CSP are untouched; DOM actions stay in-page, and
        // any native capability a mini app requests mid-run still goes through
        // the existing broker permission prompts.
        pageAgent = PageAgentHost.install(
            webView,
            getApplicationContext(),
            getIntent().getBooleanExtra(PageAgentHost.EXTRA_ENABLED, true),
            getIntent().getStringExtra(PageAgentHost.EXTRA_LANGUAGE));
        webView.loadUrl(startUrl);
    }

    private void onPageMessage(@NonNull WebView view, @NonNull WebMessageCompat message, @NonNull Uri sourceOrigin, boolean isMainFrame, @NonNull JavaScriptReplyProxy proxy) {
        if (!isMainFrame || !origin.equals(sourceOrigin.toString()) || view != webView) return;
        String data = message.getData();
        if (data == null || data.length() > 2_800_000) {
            sendStatus("protocolError", "invalid page message size");
            return;
        }
        try {
            JSONObject request = new JSONObject(data);
            if (!RPC_CHANNEL.equals(request.optString("channel")) || !constantTimeEquals(token, request.optString("token"))) throw new SecurityException("invalid bridge identity");
            replyProxy = proxy;
            sendRequestChunks(data, sourceOrigin.toString());
        } catch (Exception error) {
            sendStatus("protocolError", error.getMessage() == null ? "invalid bridge message" : error.getMessage());
        }
    }

    private void sendRequestChunks(String value, String sourceOrigin) {
        String transferId = UUID.randomUUID().toString();
        int size = IsolatedBrowserBrokerService.MAX_IPC_CHUNK_CHARS;
        int count = Math.max(1, (value.length() + size - 1) / size);
        for (int index = 0; index < count; index++) {
            int start = index * size;
            int end = Math.min(value.length(), start + size);
            Bundle data = sessionBundle();
            data.putString("origin", sourceOrigin);
            data.putString("transferId", transferId);
            data.putInt("index", index);
            data.putInt("count", count);
            data.putString("chunk", value.substring(start, end));
            Message output = Message.obtain(null, IsolatedBrowserBrokerService.MSG_REQUEST_CHUNK);
            output.setData(data);
            sendMessage(output);
        }
    }

    private void acceptResponseChunk(Bundle data) {
        int index = data.getInt("index", -1);
        try {
            OrderedChunkAccumulator.Result result = incomingResponses.accept(
                data.getString("transferId", ""),
                "",
                index,
                data.getInt("count", -1),
                data.getString("chunk"),
                SystemClock.elapsedRealtime()
            );
            if (result.complete) {
                deliverToPage(result.value);
            } else if (index == 0) {
                handler.postDelayed(() -> {
                    if (incomingResponses.pruneExpired(SystemClock.elapsedRealtime()) > 0) {
                        sendStatus("transportError", "response transfer timed out");
                    }
                }, 30_001L);
            }
        } catch (IllegalArgumentException error) {
            sendStatus("transportError", error.getMessage() == null ? "invalid response transfer" : error.getMessage());
        }
    }

    private final class GuardedClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            Uri url = request.getUrl();
            if (isLocal(url)) return false;
            sendStatus("navigationBlocked", url.toString());
            return true;
        }

        @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
            Uri parsed = Uri.parse(url);
            if (isLocal(parsed)) return false;
            sendStatus("navigationBlocked", url);
            return true;
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            return routeRequest(request, false);
        }

        @Override public void onPageCommitVisible(WebView view, String url) {
            // Earliest point guaranteed to draw the NEW page (not the old content /
            // pre-paint surface) — the safe signal to reveal + fade in.
            reveal();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (startUrl.equals(url) || isLocal(Uri.parse(url))) sendStatus("ready", origin);
            // Fallback reveal: some error/sparse pages never commit visibly in a
            // way apps expect; never leave the user stuck on the loading cover.
            reveal();
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            boolean crash = detail.didCrash();
            // Not a crash = the renderer was killed: by our unresponsive-renderer
            // watchdog, or by the system's low-memory killer while its priority was
            // waived (background). Returning true keeps THIS slot process alive; the
            // dead WebView is destroyed and never reused, and the host bridge runs the
            // rendererGone cleanup (subscriptions, native resources, pending prompts).
            String reason = crash ? "renderer crashed" : rendererKilledReason(detail);
            sendStatus("rendererGone", reason);
            if (view == webView) {
                destroyWebView(true);
                showFailure(crash ? "This app stopped unexpectedly." : "This app was paused to free up memory.", reason, true);
            }
            return true;
        }

        @Override public void onSafeBrowsingHit(WebView view, WebResourceRequest request, int threatType, SafeBrowsingResponse callback) {
            callback.backToSafety(true);
            sendStatus("safeBrowsingBlocked", request.getUrl().toString());
        }
    }

    /**
     * One routing rule for the page and for its service worker (item 20): app files come from the
     * bundle (with CSP, plus COOP/COEP only when the app opted in), and external requests load the
     * way a normal browser loads them. The host proxy (item 22) is used only where the browser's own
     * loading cannot work under this app's rules: an isolated app on COEP require-corp (the proxy
     * adds CORP). In `hosts` mode nothing loads from a host outside `allowedHosts`, passive
     * resources included (the proxy refuses those hosts too, before it sends anything).
     */
    WebResourceResponse routeRequest(WebResourceRequest request, boolean fromServiceWorker) {
        Uri url = request.getUrl();
        if (url == null) return blockedResponse();
        boolean mainFrame = !fromServiceWorker && request.isForMainFrame();
        // A worker's navigation fetch (fetch(event.request)) gets the same SPA entry fallback as the page.
        if (isLocal(url)) return serveLocal(url, fromServiceWorker ? ExternalResourceProxy.isDocumentRequest(request.getRequestHeaders()) : mainFrame);
        String scheme = url.getScheme();
        if ("data".equalsIgnoreCase(scheme) || "blob".equalsIgnoreCase(scheme)) return null;
        if (hostBlocked(url)) return blockedResponse();
        if (MODE_FULL.equals(networkMode) && "wss".equalsIgnoreCase(scheme)) { trackNetwork(url); return null; }
        if (!"https".equalsIgnoreCase(scheme)) return blockedResponse();
        // hosts mode: nothing loads from a host outside allowedHosts, passive loads included (an
        // image, font or media URL can carry the app's data out to any server).
        if (MODE_HOSTS.equals(networkMode) && !hostAllowed(url)) return blockedResponse();
        ExternalResourceProxy current = proxy;
        boolean proxiable = current != null && !mainFrame && "GET".equalsIgnoreCase(request.getMethod()) && !ExternalResourceProxy.isDocumentRequest(request.getRequestHeaders());
        if (proxiable && "require-corp".equals(embedderPolicy)) {
            trackNetwork(url, true);
            return current.fetch(url, request.getRequestHeaders());
        }
        // Browser-like: the WebView loads it itself (no isolation, or COEP credentialless, which
        // loads no-cors subresources without CORP; CORS requests need the server's CORS headers).
        if (MODE_FULL.equals(networkMode)) { trackNetwork(url); return null; }
        if (MODE_HOSTS.equals(networkMode) && hostAllowed(url)) { trackNetwork(url); return null; }
        return blockedResponse();
    }

    /**
     * COEP for an opted-in app: credentialless where this WebView supports it (Chromium 110+, a
     * conservative floor), else require-corp. credentialless loads cross-origin no-cors
     * subresources without cookies instead of demanding CORP from every server; require-corp works
     * on older WebViews because the host proxy adds CORP to every external subresource.
     */
    private String chooseEmbedderPolicy() {
        int major = -1;
        try {
            android.content.pm.PackageInfo webViewPackage = WebViewCompat.getCurrentWebViewPackage(this);
            major = chromiumMajor(webViewPackage == null ? null : webViewPackage.versionName);
        } catch (Exception ignored) {}
        return major >= COEP_CREDENTIALLESS_MIN_CHROMIUM ? "credentialless" : "require-corp";
    }

    /** Leading major of a WebView versionName ("120.0.6099.230" -> 120); -1 when unknown. */
    static int chromiumMajor(String versionName) {
        if (versionName == null) return -1;
        int end = 0;
        while (end < versionName.length() && end < 6 && Character.isDigit(versionName.charAt(end))) end++;
        if (end == 0) return -1;
        try { return Integer.parseInt(versionName.substring(0, end)); }
        catch (NumberFormatException invalid) { return -1; }
    }

    /** Read-only page global with the COOP / COEP this host sent (only for an opted-in app). */
    private String isolationInfoScript() {
        JSONObject info = new JSONObject();
        try {
            info.put("coop", OPENER_POLICY_ISOLATED);
            info.put("coep", embedderPolicy);
        } catch (Exception ignored) {}
        return "(()=>{try{Object.defineProperty(window,'__NativeKitIsolation',{value:Object.freeze("
            + info.toString() + "),enumerable:false,configurable:false,writable:false});}catch(e){}})();";
    }

    /** Popups (OAuth / login windows) need the network; a sandboxed app has none to log in to. */
    private boolean popupsAllowed() {
        return MODE_FULL.equals(networkMode) || (MODE_HOSTS.equals(networkMode) && !allowedHosts.isEmpty());
    }

    /** Where a popup may navigate its top frame: the app itself, or an https host its network mode allows. */
    private boolean popupNavigationAllowed(Uri url) {
        if (url == null) return false;
        if (isLocal(url)) return true;
        if (!"https".equalsIgnoreCase(url.getScheme()) || hostBlocked(url)) return false;
        return MODE_FULL.equals(networkMode) || (MODE_HOSTS.equals(networkMode) && hostAllowed(url));
    }

    /** `hosts` mode with no allowed host is sandboxed (same as its CSP). */
    private boolean networkAllowsProxy() {
        return MODE_FULL.equals(networkMode) || (MODE_HOSTS.equals(networkMode) && !allowedHosts.isEmpty());
    }

    /**
     * Item 20: a mini app may register a real service worker on its own origin
     * (https://<app>.nativekit.app). sw.js, importScripts() and every fetch of the worker pass
     * this ServiceWorkerClient, so they are served from the app bundle / the host proxy under the
     * same rules as the page. Push, Background Sync, Periodic Sync and Background Fetch do not
     * exist in WebView; NativeKit.webPush / backgroundSync stay the way to get those.
     * Returns false when the client could not be installed for this WebView's profile.
     */
    private boolean installServiceWorkerClient(boolean profilePartition) {
        serviceWorkerOwner = this;
        boolean routed = false;
        if (profilePartition) {
            try {
                Profile profile = WebViewCompat.getProfile(webView);
                routed = configureServiceWorkers(profile.getServiceWorkerController());
            } catch (Throwable ignored) { routed = false; }
        } else {
            try { routed = configureServiceWorkers(ServiceWorkerController.getInstance()); }
            catch (Throwable ignored) { routed = false; }
        }
        return routed;
    }

    private static boolean configureServiceWorkers(ServiceWorkerController controller) {
        if (controller == null) return false;
        ServiceWorkerWebSettings settings = controller.getServiceWorkerWebSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setBlockNetworkLoads(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        controller.setServiceWorkerClient(new RoutedServiceWorkerClient());
        return true;
    }

    /** Hands every service-worker request to the slot's current activity; refuses when there is none. */
    private static final class RoutedServiceWorkerClient extends ServiceWorkerClient {
        @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
            IsolatedBrowserActivity owner = serviceWorkerOwner;
            if (owner == null) return blockedResponse();
            return owner.routeRequest(request, true);
        }
    }

    static final String SERVICE_WORKER_UNAVAILABLE = "(function(){try{var C=window.ServiceWorkerContainer;if(!C||!C.prototype)return;Object.defineProperty(C.prototype,'register',{configurable:true,writable:true,value:function(){return Promise.reject(new DOMException('Service workers are not available on this device','NotSupportedError'));}});}catch(e){}})();";

    private void installRendererWatchdog() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_VIEW_RENDERER_CLIENT_BASIC_USAGE)) return;
        WebViewCompat.setWebViewRenderProcessClient(webView, new WebViewRenderProcessClient() {
            @Override public void onRenderProcessUnresponsive(@NonNull WebView view, WebViewRenderProcess renderer) {
                sendStatus("rendererUnresponsive", "Android WebView reported an unresponsive renderer");
                if (pendingTermination != null) handler.removeCallbacks(pendingTermination);
                pendingTermination = () -> {
                    if (renderer != null) renderer.terminate();
                    pendingTermination = null;
                };
                handler.postDelayed(pendingTermination, hangTerminationDelayMs);
            }

            @Override public void onRenderProcessResponsive(@NonNull WebView view, WebViewRenderProcess renderer) {
                if (pendingTermination != null) handler.removeCallbacks(pendingTermination);
                pendingTermination = null;
                sendStatus("rendererResponsive", "renderer recovered before forced termination");
            }
        });
    }

    private WebResourceResponse serveLocal(Uri url, boolean mainFrame) {
        try {
            String path = url.getPath();
            path = path == null ? "" : Uri.decode(path).replaceFirst("^/+", "");
            if (path.isEmpty()) path = entry;
            File file;
            try { file = IsolatedAppStore.resolveInside(packageRoot, path); }
            catch (Exception invalid) { return notFoundResponse(); }
            if (!file.isFile() && mainFrame) file = IsolatedAppStore.resolveInside(packageRoot, entry);
            if (!file.isFile() || file.getName().startsWith(".")) return notFoundResponse();
            String mime = IsolatedAppStore.mimeType(path);
            String encoding = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") ? "utf-8" : null;
            WebResourceResponse response = new WebResourceResponse(mime, encoding, new FileInputStream(file));
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-cache");
            headers.put("Content-Security-Policy", contentSecurityPolicy());
            headers.put("X-Content-Type-Options", "nosniff");
            headers.put("Referrer-Policy", "no-referrer");
            // Cross-origin isolation is opt-in (docs/MINI-APP-WEB-RUNTIME.md): an app that did not
            // opt in gets no COOP and no COEP, like a normal site, so popups keep window.opener
            // and iframes / external resources load normally. An opted-in app gets COOP
            // same-origin + COEP credentialless (WebView 110+) or require-corp (older WebView;
            // the host proxy adds CORP to external subresources then). Documents and worker
            // scripts both pass here, so dedicated workers and service workers get the same COEP.
            if (crossOriginIsolated && embedderPolicy != null) {
                headers.put("Cross-Origin-Opener-Policy", OPENER_POLICY_ISOLATED);
                headers.put("Cross-Origin-Embedder-Policy", embedderPolicy);
            }
            headers.put("Cross-Origin-Resource-Policy", "same-origin");
            response.setResponseHeaders(headers);
            return response;
        } catch (Exception error) {
            return notFoundResponse();
        }
    }

    private static WebResourceResponse notFoundResponse() {
        return textResponse(404, "Not Found", "Package resource not found");
    }

    private static WebResourceResponse blockedResponse() {
        return textResponse(403, "Forbidden", "Direct web request blocked by NativeKit policy");
    }

    private static WebResourceResponse textResponse(int status, String reason, String body) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("text/plain", "utf-8", status, reason, headers, new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    /**
     * The renderer CSP. Every mode: 'wasm-unsafe-eval' (item 23, never 'unsafe-eval'), local + blob
     * workers (item 24). `full` mode: images, fonts and media from any https origin. `hosts` mode:
     * images, fonts, media, scripts and connections only from the app's allowed hosts (no passive
     * load can carry data to another host). Scripts only from allowed hosts in both (item 22).
     */
    private String contentSecurityPolicy() {
        StringBuilder https = new StringBuilder();
        StringBuilder wss = new StringBuilder();
        for (String host : allowedHosts) {
            https.append(" https://").append(host);
            wss.append(" wss://").append(host);
        }
        if (MODE_FULL.equals(networkMode)) {
            return "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'" + https + "; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; font-src 'self' data: blob: https:; connect-src 'self' https: wss: data: blob:; worker-src 'self' blob: data:; frame-src 'self' data: blob: https:; form-action 'self' https:; base-uri 'none'; object-src 'none'";
        }
        if (MODE_SANDBOXED.equals(networkMode) || allowedHosts.isEmpty()) {
            return "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' data: blob:; form-action 'none'; base-uri 'none'; object-src 'none'";
        }
        return "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' data: blob: 'wasm-unsafe-eval'" + https + "; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:" + https + "; media-src 'self' data: blob:" + https + "; font-src 'self' data: blob:" + https + "; connect-src 'self'" + https + wss + "; worker-src 'self' blob:; frame-src 'self' data: blob:; form-action 'none'; base-uri 'none'; object-src 'none'";
    }

    private void trackNetwork(Uri url) { trackNetwork(url, false); }

    /** Counts a request for the app's network log; proxied = fetched by the host proxy for the page. */
    private synchronized void trackNetwork(Uri url, boolean proxied) {
        networkRequests += 1;
        if (proxied) proxiedRequests += 1;
        String host = url.getHost();
        if (host != null) {
            String key = host.toLowerCase(Locale.US);
            Integer current = networkHosts.get(key);
            networkHosts.put(key, (current == null ? 0 : current) + 1);
            if (proxied) {
                Integer p = proxiedHosts.get(key);
                proxiedHosts.put(key, (p == null ? 0 : p) + 1);
            }
        }
        if (networkRequests % 10 == 0) flushNetworkStats();
    }

    private synchronized void flushNetworkStats() {
        if (networkRequests == 0) return;
        try {
            java.util.List<Map.Entry<String, Integer>> entries = new ArrayList<>(networkHosts.entrySet());
            entries.sort((a, b) -> b.getValue() - a.getValue());
            JSONObject hosts = new JSONObject();
            for (int i = 0; i < Math.min(10, entries.size()); i++) hosts.put(entries.get(i).getKey(), entries.get(i).getValue());
            JSONObject payload = new JSONObject();
            payload.put("add", networkRequests);
            payload.put("hosts", hosts);
            if (proxiedRequests > 0) {
                JSONObject viaProxy = new JSONObject();
                for (Map.Entry<String, Integer> entry : proxiedHosts.entrySet()) if (hosts.has(entry.getKey())) viaProxy.put(entry.getKey(), entry.getValue());
                payload.put("proxied", proxiedRequests);
                payload.put("proxiedHosts", viaProxy);
            }
            sendStatus("netStats", payload.toString());
            // Each report carries only the requests since the last one.
            networkRequests = 0;
            proxiedRequests = 0;
            networkHosts.clear();
            proxiedHosts.clear();
        } catch (Exception ignored) {}
    }

    private void startDownload(String rawUrl) {
        Uri uri = Uri.parse(rawUrl);
        boolean permitted = "https".equalsIgnoreCase(uri.getScheme()) && !hostBlocked(uri)
            && (MODE_FULL.equals(networkMode) || (MODE_HOSTS.equals(networkMode) && hostAllowed(uri)));
        if (!permitted) { sendStatus("blocked", "web download blocked by network mode; use NativeKit fileTransfer"); return; }
        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(rawUrl).openConnection();
                connection.setConnectTimeout(15_000);
                connection.setReadTimeout(30_000);
                connection.setInstanceFollowRedirects(true);
                connection.connect();
                if (connection.getResponseCode() / 100 != 2) throw new IOException("HTTP " + connection.getResponseCode());
                String path = uri.getPath();
                String name = (path == null || path.isEmpty()) ? "download.bin" : new File(path.endsWith("/") ? path.substring(0, path.length() - 1) : path).getName();
                if (name.isEmpty() || name.length() > 120) name = "download.bin";
                File dir = new File(getFilesDir(), "isolated-downloads/" + appId);
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("Download folder could not be created");
                File target = new File(dir, name);
                long total = 0;
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(target)) {
                    byte[] buffer = new byte[16_384];
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        out.write(buffer, 0, read);
                        total += read;
                        if (total > 200L * 1024 * 1024) throw new IOException("Download exceeds the 200 MiB cap");
                    }
                }
                trackNetwork(uri);
                sendStatus("downloadComplete", name + " (" + total + " bytes → app private files)");
            } catch (Exception error) {
                sendStatus("downloadFailed", error.getMessage() == null ? "download failed" : error.getMessage());
            } finally { if (connection != null) connection.disconnect(); }
        }, "nativekit-download").start();
    }

    private boolean isLocal(Uri url) {
        return "https".equalsIgnoreCase(url.getScheme()) && originHost.equalsIgnoreCase(url.getHost()) && (url.getPort() == -1 || url.getPort() == 443);
    }

    /** A blocked site covers its subdomains and every port. */
    private boolean hostBlocked(Uri url) {
        if (blockedHosts.isEmpty()) return false;
        String host = url.getHost();
        if (host == null) return false;
        host = host.toLowerCase();
        for (String rule : blockedHosts) if (host.equals(rule) || host.endsWith("." + rule)) return true;
        return false;
    }

    private boolean hostAllowed(Uri url) {
        String host = url.getHost();
        if (host == null) return false;
        host = host.toLowerCase();
        int actualPort = url.getPort() < 0 ? 443 : url.getPort();
        for (String rule : allowedHosts) {
            String normalized = rule.toLowerCase();
            int separator = normalized.lastIndexOf(':');
            String patternHost = separator < 0 ? normalized : normalized.substring(0, separator);
            int patternPort;
            try { patternPort = separator < 0 ? 443 : Integer.parseInt(normalized.substring(separator + 1)); }
            catch (NumberFormatException invalid) { continue; }
            boolean hostMatches = patternHost.startsWith("*.")
                ? host.endsWith(patternHost.substring(1)) && !host.equals(patternHost.substring(2))
                : host.equals(patternHost);
            if (hostMatches && actualPort == patternPort) return true;
        }
        return false;
    }

    private void sendRegistration() {
        Message message = Message.obtain(null, IsolatedBrowserBrokerService.MSG_REGISTER);
        message.replyTo = incoming;
        message.setData(sessionBundle());
        sendMessage(message);
    }

    private void sendStatus(String state, String reason) {
        if (sessionId == null || token == null) return;
        Bundle data = sessionBundle();
        data.putString("state", state);
        data.putString("reason", reason == null ? "" : reason);
        Message output = Message.obtain(null, IsolatedBrowserBrokerService.MSG_STATUS);
        output.setData(data);
        sendMessage(output);
    }

    private Bundle sessionBundle() {
        Bundle data = new Bundle();
        data.putString("sessionId", sessionId);
        data.putString("rendererToken", rendererToken);
        return data;
    }

    private void sendMessage(Message message) {
        if (!bound || broker == null) {
            pendingMessages.add(message);
            return;
        }
        try { broker.send(message); }
        catch (RemoteException error) { showFailure(LOST_HOST_MESSAGE, "Could not reach the host NativeKit broker: " + error, false); }
    }

    private void handleEvalRequest(Bundle data) {
        String evalId = data.getString("evalId", "");
        String script = data.getString("script", "");
        if (evalId.isEmpty() || script.isEmpty()) return;
        WebView view = webView;
        if (view == null) {
            sendEvalResponse(evalId, "", "WebView not available");
            return;
        }
        try {
            runOnUiThread(() -> {
                try {
                    view.evaluateJavascript(script, result -> {
                        // result is JSON-encoded string from evaluateJavascript
                        sendEvalResponse(evalId, result != null ? result : "null", "");
                    });
                } catch (Throwable t) {
                    sendEvalResponse(evalId, "", t.getMessage() != null ? t.getMessage() : "eval failed");
                }
            });
        } catch (Throwable t) {
            sendEvalResponse(evalId, "", t.getMessage() != null ? t.getMessage() : "eval failed");
        }
    }

    private MiniAppSlotControls slotControls() {
        if (slotControls == null) slotControls = new MiniAppSlotControls(this, this::sendSlotEvent);
        return slotControls;
    }

    /** Host-authorized window control (see MiniAppSlotControls). */
    private void handleSlotControl(Bundle data) {
        String controlId = data.getString("controlId", "");
        String action = data.getString("action", "");
        if (!IsolatedBrowserBrokerService.isValidAskId(controlId) || !IsolatedBrowserBrokerService.SLOT_CONTROL_ACTIONS.contains(action)) return;
        JSONObject args;
        try { args = new JSONObject(data.getString("args", "{}")); } catch (Exception error) { args = new JSONObject(); }
        slotControls().handle(action, args, new MiniAppSlotControls.Result() {
            @Override public void ok(JSONObject result) { sendSlotControlResult(controlId, result == null ? "{}" : result.toString(), ""); }
            @Override public void error(String code) { sendSlotControlResult(controlId, "", code == null || code.isEmpty() ? "FAILED" : code); }
        });
    }

    private void sendSlotControlResult(String controlId, String result, String error) {
        Bundle out = new Bundle();
        out.putString("sessionId", sessionId);
        out.putString("rendererToken", rendererToken);
        out.putString("controlId", controlId);
        out.putString("result", result);
        out.putString("error", error);
        Message message = Message.obtain(null, IsolatedBrowserBrokerService.MSG_SLOT_CONTROL_RESULT);
        message.setData(out);
        try { if (broker != null) broker.send(message); } catch (Throwable ignored) {}
    }

    void sendSlotEvent(String event, JSONObject payload) {
        Bundle out = new Bundle();
        out.putString("sessionId", sessionId);
        out.putString("rendererToken", rendererToken);
        out.putString("event", event);
        out.putString("data", payload == null ? "{}" : payload.toString());
        Message message = Message.obtain(null, IsolatedBrowserBrokerService.MSG_SLOT_EVENT);
        message.setData(out);
        try { if (broker != null) broker.send(message); } catch (Throwable ignored) {}
    }

    private void sendEvalResponse(String evalId, String result, String error) {
        Bundle out = new Bundle();
        out.putString("sessionId", sessionId);
        out.putString("rendererToken", rendererToken);
        out.putString("evalId", evalId);
        out.putString("result", result);
        out.putString("error", error);
        Message message = Message.obtain(null, IsolatedBrowserBrokerService.MSG_EVAL_RESPONSE);
        message.setData(out);
        try {
            if (broker != null) broker.send(message);
        } catch (Throwable ignored) {}
    }

    private void deliverToPage(String payload) {
        JavaScriptReplyProxy proxy = replyProxy;
        if (proxy == null || payload == null || payload.length() > 2_800_000) return;
        try { proxy.postMessage(payload); }
        catch (Exception error) { sendStatus("transportError", "page response channel is unavailable"); }
    }

    static final String WEBRTC_LOCKDOWN = "(function(){var w=window;['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCRtpSender','RTCRtpReceiver','RTCRtpTransceiver','RTCIceCandidate','RTCSessionDescription','RTCDtlsTransport','RTCIceTransport','RTCSctpTransport'].forEach(function(n){try{Object.defineProperty(w,n,{value:undefined,writable:false,configurable:false,enumerable:false});}catch(e){}});})();";

    private String websocketBlockScript() {
        String rules = new org.json.JSONArray(blockedHosts).toString();
        return "(function(b){var W=window.WebSocket;if(!W)return;function blocked(u){try{var h=new URL(String(u),location.href).hostname.toLowerCase();"
            + "return b.some(function(r){return h===r||h.slice(-r.length-1)==='.'+r;});}catch(e){return false;}}"
            + "function G(u,p){if(blocked(u))throw new DOMException('This site is blocked for this app','SecurityError');return p===undefined?new W(u):new W(u,p);}"
            + "G.prototype=W.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){G[k]=W[k];});"
            + "try{Object.defineProperty(window,'WebSocket',{value:G,writable:false,configurable:false,enumerable:false});}catch(e){}})(" + rules + ");";
    }

    private static final String LOST_HOST_MESSAGE = "This app lost its connection to the main app. Close it and open it again.";

    /**
     * Shows the user a plain-language message. The technical cause goes to logcat only, so
     * the user never sees internal errors.
     */
    private void showFailure(String message, String detail, boolean canReload) {
        if (detail != null && !detail.isEmpty()) android.util.Log.w("NativeKitMiniApp", (appId == null ? "mini app" : appId) + ": " + detail);
        if (content == null) return;
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setPadding(dp(24), dp(24), dp(24), dp(24));
        TextView text = new TextView(this);
        text.setText(message);
        // Was a hard-coded slate (#1E293B) on the dark shell: unreadable.
        text.setTextColor(theme == null ? Color.WHITE : theme.text);
        text.setTextSize(17);
        text.setGravity(Gravity.CENTER);
        panel.addView(text, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        if (canReload) {
            TextView reload = MiniAppUi.filledButton(this, theme == null ? BrowserTheme.system(this) : theme, "Reload app");
            reload.setOnClickListener(view -> createWebView());
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40));
            params.topMargin = dp(18);
            panel.addView(reload, params);
        }
        content.removeAllViews();
        content.addView(panel, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    /** Builds the popup WebView (same profile as the app) and shows it over the app with a Close bar. */
    @SuppressLint("SetJavaScriptEnabled")
    private WebView openPopup() {
        closePopup();
        WebView popup = new WebView(this);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            try { WebViewCompat.setProfile(popup, IsolatedAppStore.profileName(appId)); }
            catch (Exception error) {
                // The opener lives in the app's profile; a popup in another profile could not
                // share its login, so no popup at all rather than a broken one.
                try { popup.destroy(); } catch (Exception ignored) {}
                return null;
            }
        }
        WebSettings settings = popup.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (Build.VERSION.SDK_INT >= 26) settings.setSafeBrowsingEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(popup, false);
        popup.setWebViewClient(new PopupClient());
        // The same lockdown as the app's own WebView (iOS popupContentController() keeps it too):
        // WebRTC and WebSockets never pass shouldInterceptRequest, so the scripts are the guard.
        try {
            if (!MODE_FULL.equals(networkMode)) WebViewCompat.addDocumentStartJavaScript(popup, WEBRTC_LOCKDOWN, Collections.singleton("*"));
            if (!blockedHosts.isEmpty()) WebViewCompat.addDocumentStartJavaScript(popup, websocketBlockScript(), Collections.singleton("*"));
        } catch (Exception error) {
            // No popup rather than one without the app's restrictions.
            try { popup.destroy(); } catch (Exception ignored) {}
            return null;
        }
        popup.setWebChromeClient(new WebChromeClient() {
            @Override public void onCloseWindow(WebView window) { if (window == popupView) closePopup(); }
            @Override public void onReceivedTitle(WebView view, String title) {
                if (view == popupView && popupTitle != null) popupTitle.setText(popupLabel(view.getUrl()));
            }
        });

        LinearLayout frame = new LinearLayout(this);
        frame.setOrientation(LinearLayout.VERTICAL);
        if (theme == null) theme = BrowserTheme.system(this);
        frame.setBackgroundColor(theme.ground);
        frame.setClickable(true);
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), 0, dp(8), 0);
        bar.setBackgroundColor(theme.chrome);
        TextView label = new TextView(this);
        label.setSingleLine(true);
        label.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        label.setText("Sign in");
        label.setTextColor(theme.text);
        bar.addView(label, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        if (theme == null) theme = BrowserTheme.system(this);
        View close = MiniAppUi.iconButton(this, theme, R.drawable.nk_ic_close, "Close sign-in window");
        close.setOnClickListener(clicked -> closePopup());
        bar.addView(close, new LinearLayout.LayoutParams(dp(48), dp(48)));
        frame.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)));
        frame.addView(popup, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        content.addView(frame, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        popupView = popup;
        popupFrame = frame;
        popupTitle = label;
        return popup;
    }

    private static String popupLabel(String url) {
        if (url == null) return "Sign in";
        Uri parsed = Uri.parse(url);
        String host = parsed.getHost();
        return host == null || host.isEmpty() ? "Sign in" : host;
    }

    private void closePopup() {
        WebView popup = popupView;
        View frame = popupFrame;
        popupView = null;
        popupFrame = null;
        popupTitle = null;
        if (frame != null && frame.getParent() instanceof ViewGroup) ((ViewGroup) frame.getParent()).removeView(frame);
        if (popup != null) {
            try { popup.stopLoading(); } catch (Exception ignored) {}
            try { popup.destroy(); } catch (Exception ignored) {}
        }
    }

    /**
     * The popup is a normal top-level page of the provider, so it loads like a browser tab (no
     * proxy, no app CSP). Its top-frame destinations are limited to what the app's network mode
     * allows, plus the app's own origin for the OAuth redirect / callback page (served from the
     * bundle). In `hosts` mode every frame and subresource must also be in allowedHosts (the
     * provider and its CDNs), and outside `full` mode WebRTC is removed, as in the app's view.
     */
    private final class PopupClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            if (popupNavigationAllowed(request.getUrl())) return false;
            sendStatus("navigationBlocked", String.valueOf(request.getUrl()));
            return true;
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (url == null) return blockedResponse();
            if (isLocal(url)) return serveLocal(url, request.isForMainFrame());
            String scheme = url.getScheme();
            if ("data".equalsIgnoreCase(scheme) || "blob".equalsIgnoreCase(scheme)) return null;
            if (hostBlocked(url) || !"https".equalsIgnoreCase(scheme)) return blockedResponse();
            if (request.isForMainFrame() && !popupNavigationAllowed(url)) return blockedResponse();
            // hosts mode: frames and subresources only from the app's allowed hosts, like the app.
            if (MODE_HOSTS.equals(networkMode) && !hostAllowed(url)) return blockedResponse();
            trackNetwork(url);
            return null;
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view == popupView && popupTitle != null) popupTitle.setText(popupLabel(url));
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view == popupView) closePopup();
            else { try { view.destroy(); } catch (Exception ignored) {} }
            return true;
        }
    }

    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        if (customView != null) { hideCustomView(); return; }
        WebView popup = popupView;
        if (popup != null) {
            if (popup.canGoBack()) popup.goBack();
            else closePopup();
            return;
        }
        super.onBackPressed();
    }

    private void destroyWebView(boolean rendererGone) {
        closePopup();
        cancelWebAsks();
        hideCustomView();
        if (pendingTermination != null) handler.removeCallbacks(pendingTermination);
        pendingTermination = null;
        replyProxy = null;
        incomingResponses.clear();
        WebView current = webView;
        webView = null;
        if (current != null) {
            if (!rendererGone) {
                try { current.stopLoading(); } catch (Exception ignored) {}
                try { current.loadUrl("about:blank"); } catch (Exception ignored) {}
            }
            try { current.removeAllViews(); } catch (Exception ignored) {}
            if (current.getParent() instanceof ViewGroup) ((ViewGroup) current.getParent()).removeView(current);
            try { current.destroy(); } catch (Exception ignored) {}
        }
    }

    /** Re-themes the shell when the system light/dark mode or wallpaper palette changes (uiMode is in configChanges, so the activity is not recreated). */
    @Override public void onConfigurationChanged(android.content.res.Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        BrowserTheme next = BrowserTheme.system(this);
        if (theme != null && next.dark == theme.dark && next.accent == theme.accent) return;
        theme = next;
        getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(theme.ground));
        if (shellBuilt) applyShellTheme();
        applySystemBars(getIntent().getStringExtra(EXTRA_COLOR_SCHEME));
    }

    private void applyShellTheme() {
        if (theme == null) return;
        if (shellRoot != null) shellRoot.setBackgroundColor(theme.chrome);
        if (shellToolbar != null) shellToolbar.setBackgroundColor(theme.chrome);
        if (shellDivider != null) shellDivider.setBackgroundColor(theme.border);
        if (shellTitle != null) shellTitle.setTextColor(theme.text);
        if (content != null) content.setBackgroundColor(theme.ground);
        if (cover != null) cover.setBackgroundColor(theme.ground);
        if (infoButton != null) {
            infoButton.setImageTintList(android.content.res.ColorStateList.valueOf(theme.muted));
            infoButton.setBackground(MiniAppUi.ripple(theme, MiniAppUi.shape(0x00000000, dp(24), 0, 0), dp(24)));
        }
        if (closeButton != null) {
            closeButton.setTextColor(theme.onSecondaryContainer);
            closeButton.setBackground(MiniAppUi.ripple(theme, MiniAppUi.shape(theme.secondaryContainer, dp(20), 0, 0), dp(20)));
        }
    }

    // ---- Web platform permissions & chrome (WebChromeClient) ---------------------------------
    //
    // Android WebView denies getUserMedia / geolocation and ignores <input type=file> and
    // fullscreen video unless the embedder's WebChromeClient handles them. Every permission is
    // routed to the HOST as a payload-free ask: resource kinds from a fixed list, no grant. The
    // host decides under web.<kind> (policy store, trusted prompt, Android runtime permission)
    // and answers; only then is the WebView request granted, and only for the kinds it allowed.

    private interface WebAskResult { void done(Set<String> granted); }

    private static final class WebAsk {
        final WebAskResult result;
        final Object source;
        final Runnable timeout;
        WebAsk(WebAskResult result, Object source, Runnable timeout) { this.result = result; this.source = source; this.timeout = timeout; }
    }

    /** Sends a web permission ask to the host. The result runs exactly once, on the main thread. */
    private void askHost(List<String> kinds, Object source, WebAskResult result) {
        if (sessionId == null || kinds.isEmpty() || isFinishing() || !bound) { result.done(Collections.<String>emptySet()); return; }
        String askId = UUID.randomUUID().toString();
        Runnable timeout = () -> settleWebAsk(askId, Collections.<String>emptyList());
        webAsks.put(askId, new WebAsk(result, source, timeout));
        handler.postDelayed(timeout, WEB_ASK_TIMEOUT_MS);
        Bundle data = sessionBundle();
        data.putString("askId", askId);
        data.putStringArrayList("kinds", new ArrayList<>(kinds));
        Message output = Message.obtain(null, IsolatedBrowserBrokerService.MSG_WEB_PERMISSION_ASK);
        output.setData(data);
        sendMessage(output);
    }

    private void settleWebAsk(String askId, List<String> granted) {
        WebAsk ask = webAsks.remove(askId);
        if (ask == null) return;
        handler.removeCallbacks(ask.timeout);
        Set<String> allowed = new HashSet<>();
        for (String kind : granted) if (IsolatedBrowserBrokerService.WEB_PERMISSION_KINDS.contains(kind)) allowed.add(kind);
        try { ask.result.done(allowed); } catch (Exception ignored) {}
    }

    /** Drops asks whose WebView request went away (the page navigated or cancelled it). */
    private void forgetWebAsks(Object source) {
        for (Map.Entry<String, WebAsk> entry : new ArrayList<>(webAsks.entrySet())) {
            if (entry.getValue().source == source) {
                webAsks.remove(entry.getKey());
                handler.removeCallbacks(entry.getValue().timeout);
            }
        }
    }

    /** Denies everything still waiting (WebView torn down / activity closing). */
    private void cancelWebAsks() {
        for (String askId : new ArrayList<>(webAsks.keySet())) settleWebAsk(askId, Collections.<String>emptyList());
        if (fileChooserCallback != null) {
            try { fileChooserCallback.onReceiveValue(null); } catch (Exception ignored) {}
            fileChooserCallback = null;
        }
    }

    /** Only the app's own origin may ask; frames of other origins are denied without a prompt. */
    private boolean isAppOrigin(String candidate) {
        if (candidate == null || origin == null) return false;
        String value = candidate.endsWith("/") ? candidate.substring(0, candidate.length() - 1) : candidate;
        return origin.equalsIgnoreCase(value);
    }

    /** Visible for tests: the web permission kind of a PermissionRequest resource, or null when it is never granted. */
    static String webKindForResource(String resource) {
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) return "microphone";
        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) return "cameraCapture";
        // RESOURCE_PROTECTED_MEDIA_ID (EME/DRM device id) and RESOURCE_MIDI_SYSEX are denied:
        // no host capability covers them and both expose device-level identifiers / hardware.
        return null;
    }

    private void hideCustomView() {
        View view = customView;
        WebChromeClient.CustomViewCallback callback = customViewCallback;
        customView = null;
        customViewCallback = null;
        if (view != null && view.getParent() instanceof ViewGroup) ((ViewGroup) view.getParent()).removeView(view);
        if (view != null) applyImmersive(false);
        if (callback != null) { try { callback.onCustomViewHidden(); } catch (Exception ignored) {} }
    }


    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_FILE_CHOOSER) return;
        ValueCallback<Uri[]> callback = fileChooserCallback;
        fileChooserCallback = null;
        if (callback == null) return;
        Uri[] picked = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null && clip.getItemCount() > 0) {
                List<Uri> uris = new ArrayList<>();
                for (int i = 0; i < clip.getItemCount(); i++) { Uri uri = clip.getItemAt(i).getUri(); if (uri != null) uris.add(uri); }
                picked = uris.toArray(new Uri[0]);
            } else picked = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        }
        callback.onReceiveValue(picked);
    }

    private final class GatedChromeClient extends WebChromeClient {
        @Override public void onPermissionRequest(PermissionRequest request) {
            Uri requestOrigin = request.getOrigin();
            if (requestOrigin == null || !isAppOrigin(requestOrigin.toString())) { request.deny(); return; }
            List<String> kinds = new ArrayList<>();
            for (String resource : request.getResources()) {
                String kind = webKindForResource(resource);
                if (kind != null && !kinds.contains(kind)) kinds.add(kind);
            }
            if (kinds.isEmpty()) { request.deny(); return; }
            askHost(kinds, request, granted -> {
                List<String> resources = new ArrayList<>();
                for (String resource : request.getResources()) {
                    String kind = webKindForResource(resource);
                    if (kind != null && granted.contains(kind)) resources.add(resource);
                }
                try {
                    if (resources.isEmpty()) request.deny();
                    else request.grant(resources.toArray(new String[0]));
                } catch (Exception ignored) { /* request already cancelled */ }
            });
        }

        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            forgetWebAsks(request);
        }

        /**
         * Popup login (OAuth with Google, Facebook, GitHub, ...): window.open() with a user
         * gesture opens a popup WebView over the app. The popup shares the app's WebView profile
         * (its cookies and storage) and keeps window.opener, so the provider's page can
         * postMessage the result back, exactly like a browser popup. With no COOP (the default)
         * the opener survives cross-origin navigations; with COOP same-origin (opted-in
         * isolation) the browser severs it, as in any browser.
         */
        @Override public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            if (view != webView || !isUserGesture || !popupsAllowed() || resultMsg == null) return false;
            WebView popup = openPopup();
            if (popup == null) return false;
            WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
            transport.setWebView(popup);
            resultMsg.sendToTarget();
            return true;
        }

        @Override public void onCloseWindow(WebView window) {
            if (window != null && window == popupView) closePopup();
        }

        @Override public void onGeolocationPermissionsShowPrompt(String requestOrigin, GeolocationPermissions.Callback callback) {
            // retain=false: WebView keeps no grant of its own; every page load asks the host,
            // which answers from its stored policy ("Always allow") without a new prompt.
            if (!isAppOrigin(requestOrigin)) { callback.invoke(requestOrigin, false, false); return; }
            askHost(Collections.singletonList("geolocation"), callback,
                granted -> callback.invoke(requestOrigin, granted.contains("geolocation"), false));
        }

        @Override public void onGeolocationPermissionsHidePrompt() {
            for (Map.Entry<String, WebAsk> entry : new ArrayList<>(webAsks.entrySet())) {
                if (entry.getValue().source instanceof GeolocationPermissions.Callback) forgetWebAsks(entry.getValue().source);
            }
        }

        @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
            if (fileChooserCallback != null) { filePathCallback.onReceiveValue(null); return true; }
            fileChooserCallback = filePathCallback;
            askHost(Collections.singletonList("fileChooser"), filePathCallback, granted -> {
                if (fileChooserCallback != filePathCallback) return;
                if (!granted.contains("fileChooser") || isFinishing()) {
                    fileChooserCallback = null;
                    filePathCallback.onReceiveValue(null);
                    return;
                }
                try {
                    // ACTION_GET_CONTENT with the page's accept types; the system picker returns
                    // only what the user picks (content:// grants for those files only).
                    Intent intent = params.createIntent();
                    if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    CharSequence title = params.getTitle();
                    startActivityForResult(Intent.createChooser(intent, title == null ? "Choose a file" : title), REQUEST_FILE_CHOOSER);
                } catch (Exception error) {
                    fileChooserCallback = null;
                    filePathCallback.onReceiveValue(null);
                }
            });
            return true;
        }

        @Override public void onShowCustomView(View view, CustomViewCallback callback) {
            if (customView != null) { callback.onCustomViewHidden(); return; }
            customView = view;
            customViewCallback = callback;
            view.setBackgroundColor(Color.BLACK);
            ViewGroup decor = (ViewGroup) getWindow().getDecorView();
            decor.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            applyImmersive(true);
        }

        @Override public void onHideCustomView() {
            View view = customView;
            customView = null;
            customViewCallback = null;
            if (view != null && view.getParent() instanceof ViewGroup) ((ViewGroup) view.getParent()).removeView(view);
            applyImmersive(false);
        }

        /** No grey play-button poster before a <video> has its first frame. */
        @Override public Bitmap getDefaultVideoPoster() {
            return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
        }

    }

    /** Single close path for the toolbar and the host's MSG_CLOSE (also sent by the host's trusted panel). */
    private void closeMiniApp() {
        if (!isFinishing()) finish();
    }

    /**
     * The info button only ASKS the host to open its own trusted panel. The message has
     * no payload: the host takes the app id from this channel's session record and
     * draws the panel in its own process, where nothing in this process can reach it.
     */
    private void requestTrustedPanel() {
        if (sessionId == null || isFinishing()) return;
        Message output = Message.obtain(null, IsolatedBrowserBrokerService.MSG_PANEL_OPEN);
        output.setData(sessionBundle());
        sendMessage(output);
    }

    private static String rendererKilledReason(RenderProcessGoneDetail detail) {
        if (Build.VERSION.SDK_INT >= 26) {
            int priority = detail.rendererPriorityAtExit();
            if (priority == WebView.RENDERER_PRIORITY_WAIVED || priority == WebView.RENDERER_PRIORITY_BOUND) {
                return "renderer was killed by the system to free memory";
            }
        }
        return "renderer was terminated (unresponsive or out of memory)";
    }

    /**
     * Foreground: normal UI-thread priority and an IMPORTANT renderer. Background:
     * lower this slot's UI thread to THREAD_PRIORITY_BACKGROUND, waive the renderer's
     * priority so the system reclaims it first, and pause what WebView can pause
     * safely (animations, geolocation; JavaScript keeps running). Each slot process
     * holds exactly one app, so this only ever affects the app that left the screen.
     * The host-side MiniAppResourceWatchdog applies the stricter background budget.
     */
    @Override protected void onStart() {
        super.onStart();
        applyForegroundPriority(true);
        if (slotControls != null) slotControls.onVisibilityChanged(true);
    }

    @Override protected void onResume() {
        super.onResume();
        if (slotControls != null) slotControls.onResumed(true);
    }

    @Override protected void onPause() {
        if (slotControls != null) slotControls.onResumed(false);
        super.onPause();
    }

    @Override public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, android.content.res.Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        if (slotControls != null) slotControls.onPictureInPictureModeChanged(isInPictureInPictureMode);
    }

    @Override protected void onStop() {
        applyForegroundPriority(false);
        if (slotControls != null) slotControls.onVisibilityChanged(false);
        super.onStop();
    }

    private void applyForegroundPriority(boolean foreground) {
        try {
            android.os.Process.setThreadPriority(foreground ? android.os.Process.THREAD_PRIORITY_DEFAULT : android.os.Process.THREAD_PRIORITY_BACKGROUND);
        } catch (Throwable ignored) {}
        WebView view = webView;
        if (view == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                if (foreground) view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true);
                else view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_WAIVED, false);
            } catch (Throwable ignored) {}
        }
        try {
            if (foreground) view.onResume();
            else view.onPause();
        } catch (Throwable ignored) {}
    }

    @Override protected void onDestroy() {
        if (serviceWorkerOwner == this) serviceWorkerOwner = null;
        if (slotControls != null) slotControls.release();
        flushNetworkStats();
        if (!isChangingConfigurations()) sendStatus("closed", "isolated activity closed");
        destroyWebView(false);
        if (bound) unbindService(connection);
        bound = false;
        super.onDestroy();
    }

    private static String validateAllowedHost(String raw) {
        String value = raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT);
        if (value.length() > 260 || !ALLOWED_HOST_RULE.matcher(value).matches()) throw new IllegalArgumentException("Invalid allowed host");
        int separator = value.lastIndexOf(':');
        if (separator >= 0) {
            int port;
            try { port = Integer.parseInt(value.substring(separator + 1)); }
            catch (NumberFormatException error) { throw new IllegalArgumentException("Invalid allowed host port"); }
            if (port < 1 || port > 65_535) throw new IllegalArgumentException("Invalid allowed host port");
        }
        String hostname = (separator < 0 ? value : value.substring(0, separator)).replaceFirst("^\\*\\.", "");
        if (hostname.length() > 253) throw new IllegalArgumentException("Invalid allowed host");
        return value;
    }

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    private static boolean safeEquals(String left, String right) { return left != null && left.equals(right); }

    private static boolean constantTimeEquals(String left, String right) {
        if (left == null || right == null) return false;
        int difference = left.length() ^ right.length();
        int maximum = Math.max(left.length(), right.length());
        for (int index = 0; index < maximum; index++) {
            char a = index < left.length() ? left.charAt(index) : 0;
            char b = index < right.length() ? right.charAt(index) : 0;
            difference |= a ^ b;
        }
        return difference == 0;
    }

    /** A query string the host built ("?k=v&..."), or "" when absent or not a plain query. */
    static String validStartQuery(String query) {
        if (query == null || query.isEmpty() || query.length() > 8192 || query.charAt(0) != '?') return "";
        for (int i = 0; i < query.length(); i++) {
            char c = query.charAt(i);
            if (c <= 0x20 || c >= 0x7f || c == '#' || c == '\\') return "";
        }
        return query;
    }
}
